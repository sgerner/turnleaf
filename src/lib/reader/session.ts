import { countWords } from './reading-time';
import ePub, { type Contents, type Location, type Rendition } from 'epubjs';
import { activeElement, type FocusableTarget } from '../a11y/modal-focus';
import { getResolvedLocale, t, translate, type MessageDescriptor } from '../i18n/index.svelte';

export class ReaderMessageError extends Error {
  readonly descriptor: MessageDescriptor;

  constructor(descriptor: MessageDescriptor, message?: string) {
    super(message ?? translate('en', descriptor.key, descriptor.params));
    this.name = 'ReaderMessageError';
    this.descriptor = descriptor;
  }
}
import {
  defaultAppearance,
  type Appearance,
  type ReaderColumns,
  type ReaderFlow,
  type ReaderTapZones,
  type ReadingMode,
  type ResolvedReadingMode,
  readingColorScheme,
} from './appearance';
import {
  LIGHT_PUBLISHER_MAX_TINT_ALPHA,
  blendRgb,
  clampRgbContrast,
  clampRgbContrastAgainstSurfaces,
  contrastRatio,
  formatHexColor,
  parseCssColor,
  parseCssColorWithAlpha,
  resolveReaderPalette,
  unmixTranslucentSurfaceTint,
  type ResolvedReaderPalette,
  type RgbColor,
} from './color-contrast';
import {
  getCachedReaderFontCss,
  getReaderFontFamilyName,
  getReaderFontStack,
  loadReaderFontCss,
} from './fonts';
import {
  MAX_READER_SEARCH_RESULTS,
  compareSearchCfis,
  createChapterSearchMatchIndex,
  normalizeReaderSearchQuery,
  searchSectionMatches,
  type ChapterSearchMatchIndex,
  type ChapterSearchStepSelection,
  type ReaderSearchExcerptSegment,
  type ReaderSearchCursor,
  type ReaderSectionSearchCursor,
  type ReaderSearchResult,
  type ReaderSearchStepDirection,
} from './search';
import {
  cloneFootnoteTargetIntoBody,
  extractFootnoteLabel,
  finalizeFootnoteFragment,
  isFootnoteRefElement,
  resolveFootnoteTargetElement,
  stripFootnoteBacklinks,
  type FootnoteAnchorRect,
  type ReaderFootnotePopover,
} from './footnotes';
import { hasInteractiveReaderFocus } from './interactive-focus';
import {
  parseCfiSpineIndex,
  parseKavitaXPath,
  resolveContentXPath,
  toKavitaXPath,
} from './kavita-xpath';
import {
  canonicalSectionHref,
  createSpineHrefLookup,
  directorySegments,
  indexToc,
  matchSpineHref,
  normalizeEpubPath,
  resolveDisplayHref,
  resolveTocHref,
  safeDecodeEpubPath,
  splitEpubHref,
  type TocItem,
} from './toc';

export type { TocItem } from './toc';
export type { FootnoteAnchorRect, ReaderFootnotePopover } from './footnotes';

export type ReaderDirection = 'ltr' | 'rtl';

export type ReaderAxis = 'horizontal' | 'vertical';

export interface ReaderLocation {
  cfi: string;
  endCfi?: string;
  xpath: string | null;
  href: string;
  percentage: number;
  spineIndex: number;
  pageIndex: number;
  pageCount: number;
  atLinearEnd?: boolean | undefined;
  direction?: ReaderDirection;
  axis?: ReaderAxis;
  passedAnchors?: string[];
  chapterLabel?: string | null;
}

export interface ReaderLinkReturnTarget extends Pick<ReaderLocation, 'cfi' | 'href'> {
  linkId?: string;
  linkCfi?: string;
  linkHref?: string;
}

export type ReaderLocationOrigin = 'restore' | 'page' | 'jump' | 'link' | 'return' | 'search';

interface PendingNavigationOperation {
  generation: number;
  origin: Exclude<ReaderLocationOrigin, 'restore'>;
  initialStart: ReaderLinkReturnTarget | null;
  initialPage?: { pageIndex: number; pageCount: number } | null;
  targetCfi: string | null;
  dispatched: boolean;
  completed: boolean;
  completedResizeRevision: number | null;
  sawPostCompleteSameCfi: boolean;
  reportQueued: boolean;
  aborted: boolean;
  coalescedCfi: string | null;
}

export type ReaderSearchDirection = ReaderSearchStepDirection;

export interface ReaderSearchProgress {
  results: ReaderSearchResult[];
  scannedChapters: number;
  totalChapters: number;
  truncated: boolean;
  limit: number;
  nextCursor?: ReaderSearchCursor | null | undefined;
}

export interface ReaderStreamSearchOptions {
  signal?: AbortSignal | undefined;
  limit?: number | undefined;
  cursor?: ReaderSearchCursor | null | undefined;
  onProgress?: ((progress: ReaderSearchProgress) => void) | undefined;
}

export interface ReaderStepSearchOptions {
  pivotCfi?: string | null | undefined;
  direction?: ReaderSearchDirection | undefined;
  inclusive?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export interface ReaderSearchStepOutcome {
  match: ReaderSearchResult | null;
  wrapped: boolean;
  chapterMatchIndex: number;
  chapterMatchCount: number;
  scannedChapters: number;
  totalChapters: number;
}

export function resolveSpinePercentageTarget(
  percentage: number,
  linearSectionCount: number,
): { sectionIndex: number; sectionProgress: number } | null {
  const count = Math.floor(linearSectionCount);
  if (!Number.isFinite(percentage) || !Number.isFinite(linearSectionCount) || count <= 0) {
    return null;
  }
  const clamped = Math.max(0, Math.min(1, percentage));
  if (clamped >= 1) {
    return { sectionIndex: count - 1, sectionProgress: 1 };
  }
  const scaled = Math.max(0, Math.min(count - 1e-7, clamped * count + 1e-9));
  const sectionIndex = Math.floor(scaled);
  const sectionProgress = Math.max(0, Math.min(1, scaled - sectionIndex));
  return { sectionIndex, sectionProgress };
}

export function resolveSectionPageIndex(sectionProgress: number, totalPages: number): number {
  const safeTotal = Math.max(1, Math.floor(totalPages));
  if (!Number.isFinite(sectionProgress) || sectionProgress <= 0) return 0;
  if (sectionProgress >= 1) return safeTotal - 1;
  return Math.max(0, Math.min(safeTotal - 1, Math.floor(sectionProgress * safeTotal + 1e-6)));
}

export interface ReaderSelection {
  cfi: string;
  text: string;
}

export { hasInteractiveReaderFocus } from './interactive-focus';

export type ReaderTextDirection = 'ltr' | 'rtl' | 'auto';

export interface ReaderIllustration {
  src: string;
  alt: string;
  altLang?: string | undefined;
  altDir?: ReaderTextDirection | undefined;
  caption: string;
  captionLang?: string | undefined;
  captionDir?: ReaderTextDirection | undefined;
  naturalWidth: number;
  naturalHeight: number;
  revokeOnClose: boolean;
  preferLightSurface?: boolean;
}

export interface ResolvedAnnotationLocation {
  href: string;
  spineIndex: number;
  percentage: number;
}

export { parseCfiSpineIndex } from './kavita-xpath';

export interface ReaderInitialRestoreFallback {
  cfi: string | null;
  xpath: string | null;
  percentage: number | null;
}

export type ReaderContinuousScrollAction =
  | 'scroll-line-down'
  | 'scroll-line-up'
  | 'scroll-page-down'
  | 'scroll-page-up'
  | 'scroll-start'
  | 'scroll-end';

export type ReaderKeyboardAction =
  'next' | 'previous' | 'clear-selection' | ReaderContinuousScrollAction | null;
export type ReaderReadingDirection = 'ltr' | 'rtl';
export type ReaderTapZone = 'previous' | 'center' | 'next';

const POINTER_DRAG_SLOP_PX = 10;
const SWIPE_MIN_DISTANCE_PX = 16;
const SWIPE_DIRECTION_RATIO = 1.5;
const SWIPE_MAX_DURATION_MS = 600;
const TOUCH_CLICK_SUPPRESS_MS = 400;
/** A slow drag commits a page turn once it covers this share of the page width. */
const SWIPE_DRAG_COMMIT_RATIO = 0.3;

/**
 * Interactive page-drag updates for paginated horizontal reading. `move` reports the finger's
 * horizontal travel in CSS pixels; `end` reports the resolved turn (or `null` to snap back);
 * `cancel` means the gesture was abandoned (second finger, selection, vertical scroll).
 */
export type ReaderSwipeDrag =
  | { phase: 'move'; deltaX: number }
  | { phase: 'end'; deltaX: number; action: 'next' | 'previous' | null }
  | { phase: 'cancel' };

/**
 * Resolves a finished page drag: quick flicks follow {@link resolveReaderSwipeAction}, and slower
 * drags commit once they pass {@link SWIPE_DRAG_COMMIT_RATIO} of the page width.
 */
export function resolveReaderDragAction(
  deltaX: number,
  deltaY: number,
  elapsedMs: number,
  pageWidth: number,
  direction: ReaderReadingDirection = 'ltr',
): 'previous' | 'next' | null {
  const flick = resolveReaderSwipeAction(deltaX, deltaY, elapsedMs, direction, 'horizontal');
  if (flick) return flick;
  if (!(pageWidth > 0) || Math.abs(deltaX) < pageWidth * SWIPE_DRAG_COMMIT_RATIO) return null;
  if (Math.abs(deltaX) <= SWIPE_DIRECTION_RATIO * Math.abs(deltaY)) return null;
  const forward = direction === 'rtl' ? deltaX > 0 : deltaX < 0;
  return forward ? 'next' : 'previous';
}

export function resolveReaderSwipeAction(
  deltaX: number,
  deltaY: number,
  elapsedMs: number,
  direction: ReaderReadingDirection = 'ltr',
  axis: ReaderAxis = 'horizontal',
): 'previous' | 'next' | null {
  if (elapsedMs < 0 || elapsedMs > SWIPE_MAX_DURATION_MS) {
    return null;
  }
  const absX = Math.abs(deltaX);
  const absY = Math.abs(deltaY);
  if (axis === 'vertical' && absY >= SWIPE_MIN_DISTANCE_PX && absY > SWIPE_DIRECTION_RATIO * absX) {
    return deltaY < 0 ? 'next' : 'previous';
  }
  if (absX < SWIPE_MIN_DISTANCE_PX || absX <= SWIPE_DIRECTION_RATIO * absY) {
    return null;
  }
  if (direction === 'rtl') {
    return deltaX > 0 ? 'next' : 'previous';
  }
  return deltaX < 0 ? 'next' : 'previous';
}

/** Longest external link kept, in bytes of the normalized URL (each `%XX` escape is one byte). */
const EXTERNAL_LINK_MAX_LENGTH = 2048;

function normalizedUrlByteLength(href: string): number {
  // A serialized URL is ASCII, with every other byte percent-encoded.
  return href.replace(/%[0-9a-f]{2}/gi, '_').length;
}

/**
 * Validates an EPUB `<a href>` that points outside the book. Only absolute `http:`/`https:`
 * URLs without embedded credentials, whitespace, or control characters are accepted; the
 * normalized URL is returned so callers never open the raw author string. The length cap
 * applies to the normalized URL, so a returned URL always validates again unchanged, and an
 * over-long link is dropped (it stays plain text) rather than stored.
 */
export function parseExternalLinkUrl(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  // A normalized URL is at most three characters per byte; anything longer is rejected unparsed.
  if (!trimmed || trimmed.length > EXTERNAL_LINK_MAX_LENGTH * 3) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname || url.username || url.password) return null;
  if (normalizedUrlByteLength(url.href) > EXTERNAL_LINK_MAX_LENGTH) return null;
  return url.href;
}

export function resolveReaderTapZone(
  xRatio: number,
  yRatio: number,
  direction: ReaderReadingDirection = 'ltr',
  tapZones: ReaderTapZones = 'right-handed',
): ReaderTapZone {
  if (tapZones === 'disabled') return 'center';
  if (tapZones === 'top-bottom') {
    if (yRatio < 0.3) return 'previous';
    if (yRatio <= 0.7) return 'center';
    return 'next';
  }
  if (tapZones === 'left-right') {
    // Full-height 35/30/35 columns (wider sides for one-handed page turns); follows page progression in RTL.
    const inlineRatio = direction === 'rtl' ? 1 - xRatio : xRatio;
    if (inlineRatio < 0.35) return 'previous';
    if (inlineRatio <= 0.65) return 'center';
    return 'next';
  }
  const baseRatio = direction === 'rtl' ? 1 - xRatio : xRatio;
  const inlineRatio = tapZones === 'left-handed' ? 1 - baseRatio : baseRatio;
  if (inlineRatio < 0.25) return 'previous';
  if (inlineRatio <= 0.58 && yRatio <= 0.65) return 'center';
  return 'next';
}

export function resolveReaderHardwareAction(
  direction: 'next' | 'previous',
  invert = false,
): 'next' | 'previous' {
  if (!invert) return direction;
  return direction === 'next' ? 'previous' : 'next';
}

export function resolveReaderKeyboardAction(
  event: KeyboardEvent,
  options: {
    hasOpenPanel?: boolean;
    hasSelection?: boolean;
    direction?: ReaderDirection;
    axis?: ReaderAxis;
    flow?: ReaderFlow;
    container?: ParentNode | null | undefined;
  } = {},
): ReaderKeyboardAction {
  if (event.defaultPrevented || event.isComposing) return null;
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  if (options.hasOpenPanel) return null;
  if (event.key === 'Escape') {
    return !event.shiftKey && options.hasSelection ? 'clear-selection' : null;
  }
  if (event.shiftKey && event.key !== ' ') return null;
  if (hasInteractiveReaderFocus(event, options.container)) {
    return null;
  }
  if (options.flow === 'scrolled') {
    if (event.key === 'ArrowDown') return 'scroll-line-down';
    if (event.key === 'ArrowUp') return 'scroll-line-up';
    if (event.key === 'PageDown' || (event.key === ' ' && !event.shiftKey)) {
      return 'scroll-page-down';
    }
    if (event.key === 'PageUp' || (event.key === ' ' && event.shiftKey)) {
      return 'scroll-page-up';
    }
    if (event.key === 'Home') return 'scroll-start';
    if (event.key === 'End') return 'scroll-end';
    return null;
  }
  const rtl = options.direction === 'rtl';
  if (options.axis === 'vertical') {
    if (event.key === 'ArrowDown') return 'next';
    if (event.key === 'ArrowUp') return 'previous';
  }
  if (event.key === 'ArrowLeft') return rtl ? 'next' : 'previous';
  if (event.key === 'ArrowRight') return rtl ? 'previous' : 'next';
  if (event.key === 'ArrowUp' || event.key === 'PageUp' || (event.key === ' ' && event.shiftKey)) {
    return 'previous';
  }
  if (event.key === 'ArrowDown' || event.key === 'PageDown' || event.key === ' ') {
    return 'next';
  }
  return null;
}

interface SpineSection {
  href: string;
  index: number;
  linear?: boolean | undefined;
  url?: string | undefined;
  document?: Document | undefined;
  contents?: Element | undefined;
  output?: string | undefined;
  hooks?: EpubSpineHooks | undefined;
  load: (request: (url: string) => Promise<Document>) => Promise<unknown>;
  render?: ((request?: (url: string) => Promise<Document>) => Promise<string>) | undefined;
  cfiFromRange: (range: Range) => string;
  unload: () => void;
}

interface EpubSpineContentHook {
  context?: unknown;
  register?:
    | ((callback: (document: Document, section: SpineSection) => Promise<void> | void) => void)
    | undefined;
  deregister?: ((callback: (...args: unknown[]) => unknown) => void) | undefined;
  list?: (() => unknown) | undefined;
  trigger?: ((...args: unknown[]) => Promise<unknown> | unknown) | undefined;
}

interface EpubSpineSerializeHook {
  register?:
    | ((callback: (output: string, section: SpineSection) => Promise<void> | void) => void)
    | undefined;
  trigger?: ((...args: unknown[]) => Promise<unknown> | unknown) | undefined;
}

interface EpubSpineHooks {
  content?: EpubSpineContentHook | undefined;
  serialize?: EpubSpineSerializeHook | undefined;
}

interface EpubArchiveLike {
  urlCache?: Record<string, string> | undefined;
  getText?: ((url: string) => Promise<string> | undefined) | undefined;
  createUrl?:
    ((url: string, options?: { base64?: boolean | undefined }) => Promise<string>) | undefined;
}

interface EpubResourcesLike {
  urls?: unknown;
  cssUrls?: unknown;
  replacementUrls?: unknown;
  replacements?: (() => Promise<unknown>) | undefined;
  settings?:
    | {
        replacements?: string | undefined;
        archive?: EpubArchiveLike | undefined;
        resolver?: ((href: string) => string) | undefined;
        request?: ((path: string, type: string) => Promise<string> | undefined) | undefined;
      }
    | undefined;
  createUrl?: ((url: string) => Promise<string>) | undefined;
  replaceCss?: ((archive?: unknown, resolver?: unknown) => Promise<unknown>) | undefined;
  createCssFile?:
    | ((href: string, archive?: unknown, resolver?: unknown) => Promise<string | undefined>)
    | undefined;
}

interface EpubMetadataLike {
  language?: unknown;
  direction?: string | null | undefined;
}

interface EpubPackagingLike {
  navPath?: string | false | undefined;
  ncxPath?: string | false | undefined;
  metadata?: EpubMetadataLike | undefined;
}

export interface EpubBookLike {
  archived?: boolean | undefined;
  archive?: EpubArchiveLike | undefined;
  packaging?: EpubPackagingLike | undefined;
  package?: EpubPackagingLike | undefined;
  loaded?:
    | {
        resources?: Promise<unknown> | undefined;
        spine?: Promise<unknown> | undefined;
      }
    | undefined;
  resources?: EpubResourcesLike | undefined;
  spine?:
    | {
        hooks?: EpubSpineHooks | undefined;
        spineItems?: SpineSection[] | undefined;
        get?: ((target?: unknown) => SpineSection | null | undefined) | undefined;
        each?: ((visit: (section: SpineSection) => void) => void) | undefined;
      }
    | undefined;
}

interface EpubTocItem {
  label: string;
  href: string;
  subitems?: EpubTocItem[];
}

interface EpubCfiRuntime {
  isCfiString: (cfi: string) => boolean;
  spinePos: number;
  range: boolean;
  path: {
    steps: Array<{ type: 'element' | 'text'; index: number; id: string | null } | undefined>;
    terminal: { offset: number | null } | null;
  };
}

type EpubCfiRuntimeConstructor = new (cfi?: string) => EpubCfiRuntime;

const TURNLEAF_STYLE_ID = 'epubjs-inserted-css-turnleaf';
const TURNLEAF_EXCLUDED_FONT_STYLE_ID = 'epubjs-inserted-css-turnleaf-excluded-fonts';
const EXCLUDED_FONT_BUCKET_ATTR = 'data-turnleaf-excluded-font';
const MAX_RESIZE_DISPLAY_ATTEMPTS = 4;

const SVG_NS = 'http://www.w3.org/2000/svg';
const SELECTION_DEBOUNCE_MS = 120;
const SCROLLED_LOOKAHEAD_OFFSET_PX = 500;

interface EpubRuntimeContents {
  document: Document;
  window: Window;
  sectionIndex?: number;
  range: (cfi: string, ignoreClass?: string) => Range | null;
  cfiFromRange: (range: Range, ignoreClass?: string) => string;
  resizeCheck?: () => void;
  removeSelectionListeners?: () => void;
  selectionEndTimeout?: ReturnType<typeof setTimeout> | undefined;
}

interface EpubHighlightView {
  index?: number;
  displayed?: boolean;
  section?: { index?: number };
  element?: HTMLElement;
  iframe?: HTMLIFrameElement;
  contents?: EpubRuntimeContents;
  on?: (event: string, listener: () => void) => void;
  off?: (event: string, listener: () => void) => void;
}

interface ActiveHighlightViewState {
  sectionIndex: number | null;
  overlay: SVGSVGElement | null;
  contents: Contents | null;
  onResize: (() => void) | null;
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function filterClientRects(rects: DOMRect[]): DOMRect[] {
  const nonEmpty = rects.filter((rect) => rect.width > 0 && rect.height > 0);
  return nonEmpty.filter(
    (box, boxIndex) =>
      !nonEmpty.some(
        (other, otherIndex) =>
          otherIndex !== boxIndex &&
          box.left >= other.left &&
          box.right <= other.right &&
          box.top >= other.top &&
          box.bottom <= other.bottom &&
          (otherIndex < boxIndex ||
            box.left > other.left ||
            box.right < other.right ||
            box.top > other.top ||
            box.bottom < other.bottom),
      ),
  );
}

function disableEpubSelectionListeners(contents: EpubRuntimeContents): void {
  if (contents.selectionEndTimeout !== undefined) {
    clearTimeout(contents.selectionEndTimeout);
    contents.selectionEndTimeout = undefined;
  }
  contents.removeSelectionListeners?.();
}

interface ContentReadiness {
  promise: Promise<void>;
  resolve: () => void;
  awaitingExpansion: boolean;
}

interface PendingLinkOperation {
  readonly id: number;
  readonly generation: number;
  readonly startCfi: string | null;
  readonly destinationHref: string;
  readonly resolvedTarget: string;
  readonly targetSectionHref: string;
  readonly targetFragment: { decoded: string; raw: string } | null;
  readonly returnTarget: ReaderLinkReturnTarget;
  readonly displayControlled: boolean;
  activeAttemptId: number;
  startedAttemptId: number;
  invokingAttemptId: number;
  settledAttemptId: number;
}

interface ExpandableContents {
  resizeCheck?: (() => void) | undefined;
}

interface ExpandableView {
  section?: { href?: string | undefined; index?: number | undefined } | undefined;
  contents?: Contents | undefined;
  displayed?: boolean | undefined;
  iframe?: HTMLIFrameElement | null | undefined;
  display?: ((...args: unknown[]) => Promise<unknown>) | undefined;
  destroy?: ((...args: unknown[]) => unknown) | undefined;
  expand?: ((force?: boolean) => void) | undefined;
  width?: (() => unknown) | undefined;
  pane?: { render?: (() => void) | undefined } | undefined;
}

interface RenditionViewCollection {
  length?: number | undefined;
  forEach?: ((callback: (view: ExpandableView) => void) => void) | undefined;
}

interface ExpandableRendition {
  q?: unknown;
  displaying?:
    | {
        promise?: Promise<unknown> | undefined;
        resolve?: ((value?: unknown) => void) | undefined;
        reject?: ((reason?: unknown) => void) | undefined;
      }
    | undefined;
  manager?:
    | {
        rendered?: boolean | undefined;
        isPaginated?: boolean | undefined;
        container?: HTMLElement | undefined;
        layout?: { delta?: number | undefined } | undefined;
        settings?:
          | {
              axis?: string | undefined;
              direction?: string | undefined;
              rtlScrollType?: string | undefined;
            }
          | undefined;
        views?: RenditionViewCollection | undefined;
        scrollTo?: ((x: number, y: number, silent?: boolean) => void) | undefined;
        clear?: ((...args: unknown[]) => unknown) | undefined;
        createView?: ((...args: unknown[]) => ExpandableView) | undefined;
      }
    | undefined;
  views?: (() => RenditionViewCollection | null | undefined) | undefined;
}

const ABORTED_VIEW_DISPLAY = 'TurnleafViewDisplayAborted';
const ABORTED_SPINE_SANITIZE = 'TurnleafSpineSanitizeAborted';

function createAbortedViewDisplayError(): Error {
  const error = new Error('EPUB view destroyed before display completed.');
  error.name = ABORTED_VIEW_DISPLAY;
  return error;
}

function isAbortedViewDisplayError(error: unknown): boolean {
  return error instanceof Error && error.name === ABORTED_VIEW_DISPLAY;
}
function createAbortedSpineSanitizeError(): Error {
  const error = new Error('EPUB chapter sanitization aborted before serialization.');
  error.name = ABORTED_SPINE_SANITIZE;
  return error;
}

function isAbortedSpineSanitizeError(error: unknown): boolean {
  return error instanceof Error && error.name === ABORTED_SPINE_SANITIZE;
}

interface EpubLayoutInternal {
  name?: string;
  width: number;
  height: number;
  columnWidth: number;
  gap: number;
  divisor: number;
  delta: number;
  _flow?: string;
  settings: {
    direction?: string;
    spread?: string;
  };
  props?: {
    delta?: number;
    divisor?: number;
    columnWidth?: number;
  };
  calculate: (width: number, height: number, gap?: number) => void;
  format: (contents: Contents, section?: unknown, axis?: string) => unknown;
}

type EpubContentsInternal = Omit<Contents, 'writingMode' | 'columns'> & {
  writingMode?: (mode?: string) => string;
  columns?: (width: number, height: number, columnWidth: number, gap: number, dir?: string) => void;
};

interface EpubViewInternal {
  contents?: EpubContentsInternal;
  displayed?: boolean;
  element?: HTMLElement;
  writingMode?: string;
  settings?: {
    axis?: string;
    flow?: string;
  };
  section?: { href?: string; index?: number };
  load?: (contents: string) => Promise<EpubContentsInternal>;
  destroy?: (...args: unknown[]) => unknown;
  expand?: (force?: boolean) => void;
  setAxis?: (axis: string) => void;
  setWritingMode?: (mode: string) => void;
  emit?: (event: string, value: unknown) => void;
  offset?: () => { left: number; top: number };
  position?: () => DOMRect;
}

interface EpubManagerInternal {
  isPaginated?: boolean;
  writingMode?: string;
  scrollLeft?: number;
  layout?: EpubLayoutInternal;
  container?: HTMLElement;
  settings?: {
    axis?: string;
    direction?: string;
    gap?: number;
    offset?: number;
  };
  views?: {
    length?: number;
    find?: (section: unknown) => EpubViewInternal | undefined;
    first?: () => EpubViewInternal | undefined;
    forEach?: (callback: (view: EpubViewInternal) => void) => void;
  };
  createView?: (section: unknown, forceRight?: boolean) => EpubViewInternal;
  clear?: (...args: unknown[]) => unknown;
  resize?: (...args: unknown[]) => unknown;
  applyLayout?: (layout: EpubLayoutInternal) => void;
  updateLayout?: () => void;
  updateAxis?: (axis: string, forceUpdate?: boolean) => void;
  moveTo?: (offset: { left: number; top: number }, width?: number) => void;
  scrollBy?: (x: number, y: number, silent?: boolean) => void;
  scrollTo?: (x: number, y: number, silent?: boolean) => void;
  display?: (
    section: { href?: string; index?: number },
    target?: string | number,
  ) => Promise<unknown>;
  next?: () => Promise<unknown> | undefined;
  prev?: () => Promise<unknown> | undefined;
}

type EpubReferenceKind = 'link' | 'media' | 'resource' | 'stylesheet';

const RESOURCE_ATTRIBUTES = new Set([
  'action',
  'background',
  'cite',
  'data',
  'formaction',
  'href',
  'longdesc',
  'manifest',
  'poster',
  'src',
  'xlink:href',
]);

const MAX_STYLESHEET_CACHE_ENTRIES = 32;
export const MAX_STYLESHEET_IMPORT_DEPTH = 4;
export const MAX_STYLESHEET_IMPORT_COUNT = 16;
export const MAX_CSS_INPUT_LENGTH = 512 * 1024;
export const MAX_CSS_FUNCTION_DEPTH = 32;
export const MAX_CSS_TOKEN_BUDGET = 200_000;
const MAX_CSS_DATA_URI_LENGTH = MAX_CSS_INPUT_LENGTH * 3 + 128;

const SAFE_DATA_IMAGE = /^data:image\/(?:gif|jpe?g|png|webp|avif);base64,[a-z0-9+/=\t\r\n ]+$/i;
const SAFE_DATA_FONT =
  /^data:(?:font\/(?:woff2?|ttf|otf|sfnt|collection|opentype|truetype)|application\/(?:font-woff2?|font-sfnt|vnd\.ms-opentype|x-font-(?:ttf|truetype|opentype|otf|woff)))(?:;charset=[a-z0-9._-]+)?;base64,[a-z0-9+/=\t\r\n ]+$/i;
const SAFE_DATA_MEDIA =
  /^data:(?:audio\/(?:aac|flac|mp3|mp4|mpeg|ogg|opus|vorbis|wav|wave|webm|x-aac|x-aiff|x-flac|x-m4a|x-pn-wav|x-wav|vnd\.wave)|video\/(?:mp4|ogg|quicktime|webm|x-m4v));base64,[a-z0-9+/=\t\r\n ]+$/i;
const SAFE_DATA_STYLESHEET = /^data:text\/css(?:;charset=[^;,\r\n]+)?(?:;base64)?,/i;
const BASE64_PAYLOAD = /^[a-z0-9+/=\t\r\n ]*$/i;
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const UNSAFE_CSS_CONTROL_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CSS_REQUIRES_TOKENIZATION = /[@(<>\\\u0000-\u0008\u000b-\u001f\u007f]|\/\*/;
const EPUB_ARCHIVE_ORIGIN = 'https://epub.turnleaf.invalid';
const EPUBJS_THEME_STYLE_PREFIX = 'epubjs-inserted-css-';
function buildProseOverrideSelector(tag: 'p' | 'li' | 'dd'): string {
  return [
    tag,
    `:not(blockquote ${tag})`,
    `:not(aside ${tag})`,
    `:not(pre ${tag})`,
    `:not(figcaption ${tag})`,
    ':not([align="center"])',
    ':not([align="right"])',
    ':not([style*="text-align: center"])',
    ':not([style*="text-align:center"])',
    ':not([style*="text-align: right"])',
    ':not([style*="text-align:right"])',
    ':not([class*="center" i])',
    ':not([class*="centred" i])',
    ':not([class*="right" i])',
    ':not([class*="scene-break" i])',
    ':not([class*="scenebreak" i])',
    ':not([class*="thought-break" i])',
    ':not([class*="epigraph" i])',
    ':not([class*="ornament" i])',
    ':not([class*="dinkus" i])',
    ':not([class*="asterism" i])',
    ':not([class*="dedication" i])',
    ':not([class*="heading" i])',
    ':not([class*="title" i])',
    ':not([class*="subtitle" i])',
    ':not([class*="signature" i])',
    ':not([class*="attribution" i])',
  ].join('');
}

const PUBLISHER_PROSE_OVERRIDE_SELECTOR = [
  buildProseOverrideSelector('p'),
  buildProseOverrideSelector('li'),
  buildProseOverrideSelector('dd'),
].join(', ');

const HEADING_FONT_SUBTREE_TAGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hgroup'] as const;

const TECHNICAL_FONT_SUBTREE_TAGS = [
  'code',
  'pre',
  'kbd',
  'samp',
  'tt',
  'var',
  'math',
  'svg',
] as const;

const PUBLISHER_EXCLUDED_FONT_SUBTREE_TAGS = [
  ...HEADING_FONT_SUBTREE_TAGS,
  ...TECHNICAL_FONT_SUBTREE_TAGS,
] as const;

const PUBLISHER_EXCLUDED_FONT_ROOT_SELECTOR = PUBLISHER_EXCLUDED_FONT_SUBTREE_TAGS.join(', ');

const TECHNICAL_FONT_SUBTREE_EXCLUSIONS = TECHNICAL_FONT_SUBTREE_TAGS.map(
  (tag) => `:not(${tag}):not(${tag} *)`,
).join('');

const PUBLISHER_EXCLUDED_FONT_SUBTREE_EXCLUSIONS = PUBLISHER_EXCLUDED_FONT_SUBTREE_TAGS.map(
  (tag) => `:not(${tag}):not(${tag} *)`,
).join('');

function nodeAffectsExcludedPublisherFonts(node: Node): boolean {
  if (nodeContainsAuthorStyleOrLink(node)) return true;
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const element = node as Element;
  if (element.localName.toLowerCase() === 'body') return true;
  if (
    typeof element.matches === 'function' &&
    element.matches(PUBLISHER_EXCLUDED_FONT_ROOT_SELECTOR)
  ) {
    return true;
  }
  if (
    typeof element.querySelector === 'function' &&
    element.querySelector(PUBLISHER_EXCLUDED_FONT_ROOT_SELECTOR) !== null
  ) {
    return true;
  }
  return false;
}

const PROSE_FONT_TARGET_TAGS = [
  'p',
  'li',
  'dd',
  'dt',
  'blockquote',
  'aside',
  'figcaption',
  'figure',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'main',
  'nav',
  'address',
  'ol',
  'ul',
  'dl',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'caption',
  'span',
  'a',
  'em',
  'strong',
  'i',
  'b',
  'u',
  's',
  'small',
  'sub',
  'sup',
  'cite',
  'q',
  'dfn',
  'abbr',
  'mark',
  'time',
  'ins',
  'del',
  'ruby',
  'rb',
  'rt',
  'rp',
  'bdi',
  'bdo',
  'summary',
  'details',
  'label',
] as const;

const PROSE_FONT_TARGET_TAG_SET = new Set<string>(PROSE_FONT_TARGET_TAGS);

const PROSE_FONT_OVERRIDE_ROOT_SELECTOR =
  ':is(:root:not(#turnleaf-s1):not(#turnleaf-s2):not(#turnleaf-s3):not(#turnleaf-s4):not(#turnleaf-s5):not(#turnleaf-s6), :root:not(#turnleaf-s7):not(#turnleaf-s8):not(#turnleaf-s9):not(#turnleaf-s10):not(#turnleaf-s11):not(#turnleaf-s12))';

const PUBLISHER_PROSE_FONT_OVERRIDE_SELECTOR = `${PROSE_FONT_OVERRIDE_ROOT_SELECTOR} body :is(${PROSE_FONT_TARGET_TAGS.join(', ')})${PUBLISHER_EXCLUDED_FONT_SUBTREE_EXCLUSIONS}`;

const UNSTYLED_PROSE_FONT_OVERRIDE_SELECTOR = `${PROSE_FONT_OVERRIDE_ROOT_SELECTOR} body :is(${PROSE_FONT_TARGET_TAGS.join(', ')}, ${HEADING_FONT_SUBTREE_TAGS.join(', ')})${TECHNICAL_FONT_SUBTREE_EXCLUSIONS}`;

interface ExcludedPublisherFontCacheEntry {
  styleSignature: number;
  domVersion: number;
  sanitized: boolean;
  css: string;
}

function setStyleElementDisabled(
  style: (Element & { disabled?: boolean; sheet?: CSSStyleSheet | null }) | null,
  disabled: boolean,
): void {
  if (!style) return;
  style.disabled = disabled;
  if (style.sheet) {
    style.sheet.disabled = disabled;
  }
}

function computeAuthorStyleSignature(doc: Document): number {
  let hash = 0x811c9dc5;
  const sheets = doc.styleSheets;
  if (!sheets) return hash;
  for (let i = 0; i < sheets.length; i += 1) {
    const sheet = sheets[i];
    if (!sheet) continue;
    const owner = sheet.ownerNode as Element | null;
    if (isInternalReaderStyleElement(owner)) continue;
    hash = fnv1aUpdateNumber(hash, sheet.disabled ? 1 : 0);
    hash = fnv1aUpdateString(hash, sheet.media?.mediaText ?? '');
    try {
      hash = fnv1aUpdateNumber(hash, sheet.cssRules?.length ?? 0);
    } catch {
      hash = fnv1aUpdateNumber(hash, owner?.textContent?.length ?? -1);
    }
  }
  return hash;
}

const AUTHOR_COLOR_PROPERTIES = new Set([
  'color',
  'background',
  'background-color',
  'background-image',
  'border',
  'border-color',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'border-block',
  'border-block-start',
  'border-block-end',
  'border-block-color',
  'border-block-start-color',
  'border-block-end-color',
  'border-inline',
  'border-inline-start',
  'border-inline-end',
  'border-inline-color',
  'border-inline-start-color',
  'border-inline-end-color',
  'column-rule',
  'column-rule-color',
  '-webkit-column-rule',
  '-webkit-column-rule-color',
]);
const DESCENDANT_COLOR_RESET_SELECTOR =
  ':where(body *:not(a[href]):not(a[href] *):not(svg):not(svg *):not(img):not(video):not(canvas))';

/**
 * Local-only Content Security Policy prepended into every sanitized EPUB chapter `<head>`
 * before `Section.render()` serializes `iframe.srcdoc` (intersecting with parent `index.html`):
 * - Restrictive defaults retained: `default-src 'none'`, `script-src 'none'` (alongside iframe
 *   `sandbox="allow-same-origin"` without `allow-scripts`), `connect-src 'none'`, `frame-src 'none'`,
 *   `object-src 'none'`, `form-action 'none'`, `manifest-src 'none'`, and `worker-src 'none'`.
 * - `base-uri 'self'`: required for `epub.js` `replaceBase` (`<base href="${origin}${section.url}">`)
 *   on Android (`https://localhost`) and iOS (`capacitor://localhost`), blocking external `<base>`.
 * - `style-src 'self' 'unsafe-inline' data: blob:`: required for sanitized `<style>` blocks, author
 *   inline `style` attributes when `publisherStyles` is enabled, `epub.js` theme & column pagination
 *   styles, and sanitized `blob:`/`data:` manifest stylesheets.
 * - `font-src`, `img-src`, and `media-src` `'self' data: blob:`: required for packaged EPUB fonts,
 *   raster/SVG images, and `<audio>`/`<video>` media unpacked into same-origin `blob:` or allowlisted
 *   base64 `data:` URLs while blocking all remote `http:`/`https:` targets.
 */
export const EPUB_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "base-uri 'self'",
  "connect-src 'none'",
  "font-src 'self' data: blob:",
  "form-action 'none'",
  "frame-src 'none'",
  "img-src 'self' data: blob:",
  "manifest-src 'none'",
  "media-src 'self' data: blob:",
  "object-src 'none'",
  "script-src 'none'",
  "style-src 'self' 'unsafe-inline' data: blob:",
  "worker-src 'none'",
].join('; ');
const PASSAGE_BLOCK_TAGS = new Set([
  'p',
  'li',
  'blockquote',
  'pre',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'dt',
  'dd',
  'figcaption',
]);
const FOCUSABLE_LINK_SELECTOR = 'a[href], area[href]';
/** Sanitized external `<a>` links keep their validated URL here instead of `href`. */
const EXTERNAL_LINK_ATTR = 'data-turnleaf-external-href';
const EXTERNAL_LINK_SELECTOR = `a[${EXTERNAL_LINK_ATTR}]`;
const ILLUSTRATION_CONTROL_ATTR = 'data-turnleaf-illustration';
const ILLUSTRATION_FALLBACK_LABEL_ATTR = 'data-turnleaf-illustration-label';
const ILLUSTRATION_CONTROL_SELECTOR = `[${ILLUSTRATION_CONTROL_ATTR}]`;
const FOCUSABLE_CONTENT_SELECTOR = `${FOCUSABLE_LINK_SELECTOR}, ${EXTERNAL_LINK_SELECTOR}, ${ILLUSTRATION_CONTROL_SELECTOR}`;
const INTERACTIVE_ILLUSTRATION_ANCESTOR_SELECTOR =
  'a[href], area[href], button, input, select, textarea, audio, video, summary, [contenteditable="true"], [role="button"], [role="link"]';
const LATE_LAYOUT_RESOURCE_TAGS = new Set([
  'img',
  'image',
  'svg',
  'object',
  'video',
  'audio',
  'iframe',
  'input',
  'link',
]);
const NATIVELY_FOCUSABLE_SELECTOR =
  'a[href], area[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [contenteditable="true"]';
const SAVED_TABINDEX_ATTR = 'data-turnleaf-tabindex';
const SAVED_FOCUSABLE_ATTR = 'data-turnleaf-focusable';
const FONT_STYLE_ATTR = 'data-turnleaf-fonts';
const INITIAL_FONT_READY_BUDGET_MS = 150;
const DEFERRED_FONT_DECODE_BUDGET_MS = 1_000;
const LIGHT_NON_SURFACE_TAGS = new Set([
  'area',
  'br',
  'link',
  'map',
  'meta',
  'param',
  'script',
  'source',
  'style',
  'track',
  'wbr',
]);
const CSS_GRADIENT_PATTERN = /(?:linear|radial|conic)-gradient\s*\(/i;
const GRADIENT_COLOR_TOKEN_PATTERN =
  /#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\b|(?:rgba?|hsla?|oklch|oklab|lab|lch|color)\([^()]+\)/gi;

function extractGradientSurfaceColor(backgroundImage: string): {
  rgb: RgbColor;
  alpha: number;
} | null {
  if (!CSS_GRADIENT_PATTERN.test(backgroundImage)) return null;
  const stops: Array<{ rgb: RgbColor; alpha: number }> = [];
  for (const match of backgroundImage.matchAll(GRADIENT_COLOR_TOKEN_PATTERN)) {
    const parsed = parseCssColorWithAlpha(match[0]);
    if (parsed && parsed.alpha > 0) {
      stops.push(parsed);
    }
  }
  if (stops.length === 0) return null;
  let weightSum = 0;
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let alphaSum = 0;
  for (const stop of stops) {
    weightSum += stop.alpha;
    rSum += stop.rgb[0] * stop.alpha;
    gSum += stop.rgb[1] * stop.alpha;
    bSum += stop.rgb[2] * stop.alpha;
    alphaSum += stop.alpha;
  }
  if (weightSum <= 0) return null;
  return {
    rgb: [Math.round(rSum / weightSum), Math.round(gSum / weightSum), Math.round(bSum / weightSum)],
    alpha: Math.min(1, alphaSum / stops.length),
  };
}

interface LightPublisherSurfaceState {
  paletteSignature: string;
  sanitized: boolean;
  dirty: boolean;
  resyncQueued: boolean;
  drainMutations: (() => void) | null;
  disconnect: (() => void) | null;
}

function getLightSurfacePaletteSignature(palette: ResolvedReaderPalette): string {
  const { highlight } = palette;
  return `${palette.background}\0${palette.text}\0${highlight.fill}\0${highlight['fill-opacity']}\0${highlight.stroke}\0${highlight['stroke-opacity']}\0${highlight['stroke-width']}\0${highlight['mix-blend-mode']}`;
}

function isInternalReaderStyleElement(node: Node | null | undefined): boolean {
  if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
  const element = node as Element;
  if (element.localName.toLowerCase() !== 'style') return false;
  return element.id.startsWith(EPUBJS_THEME_STYLE_PREFIX) || element.hasAttribute(FONT_STYLE_ATTR);
}

function isAuthorStyleOrLinkElement(node: Node | null | undefined): boolean {
  if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
  const element = node as Element;
  const tag = element.localName.toLowerCase();
  if (tag === 'style') return !isInternalReaderStyleElement(element);
  return tag === 'link';
}

function nodeContainsAuthorStyleOrLink(node: Node): boolean {
  if (isAuthorStyleOrLinkElement(node)) return true;
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const element = node as Element;
  if (typeof element.querySelectorAll !== 'function') return false;
  for (const candidate of element.querySelectorAll('style, link')) {
    if (isAuthorStyleOrLinkElement(candidate)) return true;
  }
  return false;
}

const VIEWPORT_RECT_EPSILON = 0.5;
const MAX_LINK_BUCKET_SPAN = 256;

interface ViewportMetrics {
  viewportWidth: number;
  viewportHeight: number;
  frameWidth: number;
  frameHeight: number;
  frameOffsetLeft: number;
  frameOffsetTop: number;
  scrollLeft: number;
  scrollTop: number;
}

type FocusableContentElement = HTMLElement | SVGElement;

interface IndexedLink {
  link: FocusableContentElement;
  rects: DOMRect[];
}

interface ContentLinkState {
  links: FocusableContentElement[];
  visibleLinks: Set<FocusableContentElement>;
  buckets: Map<number, IndexedLink[]>;
  wideLinks: IndexedLink[];
  bucketWidth: number;
  bucketAxis: 'x' | 'y';
  syncedIllustrationFallback: string;
  layoutRevision: number;
  indexed: boolean;
  indexedLayoutGeneration: number;
  indexedLayoutRevision: number;
  indexedFrameWidth: number;
  indexedFrameHeight: number;
  indexedViewportWidth: number;
  indexedViewportHeight: number;
  hasSynced: boolean;
  syncedLayoutGeneration: number;
  syncedLayoutRevision: number;
  syncedFrameWidth: number;
  syncedFrameHeight: number;
  syncedViewportWidth: number;
  syncedViewportHeight: number;
  syncedFrameOffsetLeft: number;
  syncedFrameOffsetTop: number;
  syncedScrollLeft: number;
  syncedScrollTop: number;
}

const BASE_MIN_SPREAD_WIDTH_PX = 800;
const MIN_SPREAD_COLUMN_MEASURE_EM = 20;
const FORCED_TWO_COLUMN_BASE_MIN_SPREAD_WIDTH_PX = 600;
const FORCED_TWO_COLUMN_MIN_MEASURE_EM = 15;
const MAX_COLUMN_MEASURE_EM = 30;

export interface ReaderPaginationLayout {
  columns: 1 | 2;
  spread: 'none' | 'auto';
  gap: number;
  minSpreadWidth: number;
  stageWidth: number;
  stageHeight: number;
}

type InternalRendition = Rendition & {
  settings?: Record<string, unknown>;
  displaying?: { promise?: Promise<unknown> };
  q?: {
    running?: unknown;
    defered?: { promise?: Promise<unknown> };
  };
  manager?: {
    settings?: Record<string, unknown>;
    stage?: unknown;
    views?: { length?: number };
    isRendered?: () => boolean;
  };
  spread?: (spread: string, min?: number) => void;
};

export function resolveReaderPaginationLayout(
  viewportWidth: number,
  viewportHeight: number,
  appearance: Pick<Appearance, 'fontSize' | 'margin'> &
    Partial<Pick<Appearance, 'columns' | 'flow'>>,
  axis: ReaderAxis = 'horizontal',
): ReaderPaginationLayout {
  const safeFontSize =
    Number.isFinite(appearance.fontSize) && appearance.fontSize > 0
      ? Math.min(34, Math.max(14, appearance.fontSize))
      : defaultAppearance.fontSize;
  const safeMargin =
    Number.isFinite(appearance.margin) && appearance.margin >= 0
      ? Math.min(56, Math.max(8, Math.round(appearance.margin)))
      : defaultAppearance.margin;
  const isScrolled = appearance.flow === 'scrolled';
  const columnsPreference: ReaderColumns =
    appearance.columns === 'single' || appearance.columns === 'two' || appearance.columns === 'auto'
      ? appearance.columns
      : defaultAppearance.columns;
  const gap = safeMargin * 2;
  const minColumnWidth = Math.ceil(
    (columnsPreference === 'two'
      ? FORCED_TWO_COLUMN_MIN_MEASURE_EM
      : MIN_SPREAD_COLUMN_MEASURE_EM) * safeFontSize,
  );
  const maxColumnWidth = Math.floor(MAX_COLUMN_MEASURE_EM * safeFontSize);
  const baseMinSpreadWidth =
    columnsPreference === 'two'
      ? FORCED_TWO_COLUMN_BASE_MIN_SPREAD_WIDTH_PX
      : BASE_MIN_SPREAD_WIDTH_PX;
  const minSpreadWidth = Math.max(baseMinSpreadWidth, 2 * (minColumnWidth + gap));
  const spread: 'none' | 'auto' =
    axis === 'vertical' || isScrolled || columnsPreference === 'single' ? 'none' : 'auto';
  const normalizedWidth = Math.max(0, Math.floor(viewportWidth));
  const normalizedHeight = Math.max(0, Math.floor(viewportHeight));

  if (normalizedWidth <= 0 || normalizedHeight <= 0) {
    return {
      columns: 1,
      spread,
      gap,
      minSpreadWidth,
      stageWidth: 0,
      stageHeight: 0,
    };
  }

  if (axis === 'vertical') {
    return {
      columns: 1,
      spread: 'none',
      gap,
      minSpreadWidth: Math.max(minSpreadWidth, normalizedWidth + gap),
      stageWidth: Math.max(1, normalizedWidth),
      stageHeight: normalizedHeight,
    };
  }

  const maxSingleStageWidth = maxColumnWidth + gap;
  if (isScrolled || columnsPreference === 'single') {
    return {
      columns: 1,
      spread: 'none',
      gap,
      minSpreadWidth: Math.max(minSpreadWidth, normalizedWidth + gap),
      stageWidth: Math.max(1, Math.min(normalizedWidth, maxSingleStageWidth)),
      stageHeight: normalizedHeight,
    };
  }

  if (normalizedWidth >= minSpreadWidth) {
    const evenViewportWidth = normalizedWidth - (normalizedWidth % 2);
    const maxSpreadStageWidth = 2 * (maxColumnWidth + gap);
    return {
      columns: 2,
      spread: 'auto',
      gap,
      minSpreadWidth,
      stageWidth: Math.max(2, Math.min(evenViewportWidth, maxSpreadStageWidth)),
      stageHeight: normalizedHeight,
    };
  }

  return {
    columns: 1,
    spread: 'auto',
    gap,
    minSpreadWidth,
    stageWidth: Math.max(1, Math.min(normalizedWidth, maxSingleStageWidth)),
    stageHeight: normalizedHeight,
  };
}

const POINTER_DRAG_THRESHOLD_PX = 8;
const RECENT_SCROLL_GUARD_MS = 200;
const HORIZONTAL_CLIP_OVERFLOWS = new Set(['auto', 'scroll', 'hidden', 'clip']);
const SVG_DIMENSION_PATTERN = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i;
const SKIPPED_TEXT_PARENTS = new Set([
  'defs',
  'desc',
  'noscript',
  'script',
  'style',
  'template',
  'title',
]);

interface EpubCfiPair {
  start: string;
  end: string;
}

interface EpubMappingLike {
  layout?: EpubLayoutLike;
  horizontal?: boolean;
  direction?: string;
  page: (
    contents: Contents,
    cfiBase: string,
    start: number,
    end: number,
  ) => EpubCfiPair | undefined;
  findStart?: (root: Node, start: number, end: number) => Range;
  findEnd?: (root: Node, start: number, end: number) => Range;
  findTextStartRange?: (node: Node, start: number, end: number) => Range;
  findTextEndRange?: (node: Node, start: number, end: number) => Range;
  splitTextNodeIntoRanges?: (node: Node, splitter?: string) => Range[];
  rangePairToCfiPair: (cfiBase: string, rangePair: { start: Range; end: Range }) => EpubCfiPair;
}

interface EpubLayoutLike {
  gap?: number;
  divisor?: number;
  columnWidth?: number;
  pageWidth?: number;
  height?: number;
  delta?: number;
  props?: { gap?: number };
  format?: (contents: Contents, section?: unknown, axis?: string) => unknown;
}

interface EpubViewLike {
  contents?: Contents;
  section?: unknown;
  axis?: string;
  displayed?: boolean;
  iframe?: HTMLIFrameElement;
  pane?: { render?: () => void };
  expand?: (force?: boolean) => void;
}

interface EpubViewsCollectionLike {
  length?: number;
  forEach?: (callback: (view: EpubViewLike | undefined) => void) => void;
}

interface EpubManagerLike {
  stage?: { size?: () => { width: number; height: number } };
  _stageSize?: { width: number; height: number };
  isPaginated?: boolean;
  settings?: { axis?: string; direction?: string };
  layout?: EpubLayoutLike;
  mapping?: EpubMappingLike;
  views?: EpubViewsCollectionLike;
  location?: unknown;
  currentLocation?: () => unknown;
  paginatedLocation?: () => unknown;
  scrolledLocation?: () => unknown;
  updateLayout?: () => void;
  setLayout?: (layout: EpubLayoutLike) => void;
  updateAxis?: (axis: string, forceUpdate?: boolean) => void;
  resize?: (width?: number, height?: number, epubcfi?: string) => void;
}

interface VisualTextNodeEntry {
  node: Text;
  domIndex: number;
  rect: DOMRect;
  axisStart: number;
  axisEnd: number;
}

interface SectionVisualIndex {
  horizontal: boolean;
  direction: string;
  pageSpan: number;
  layoutSignature: string;
  entries: VisualTextNodeEntry[];
  sortedEntries: VisualTextNodeEntry[];
  sortedAxisStarts: Float64Array;
  sortedAxisEnds: Float64Array;
  prefixMaxEnds: Float64Array;
  isDomMonotone: boolean;
}

interface SectionStyleRuleFlags {
  styleRevision: number;
  sheetStateHash: number;
  hasTabIndexLayoutRules: boolean;
  hasFocusLayoutRules: boolean;
}

interface CachedSectionTextNodes {
  root: Element;
  nodes: Text[];
  nodesDirty: boolean;
  styleRevision: number;
  imageRevision: number;
  styleRuleFlags: SectionStyleRuleFlags | null;
  visualIndex: SectionVisualIndex | null;
  drainMutations: (() => void) | null;
  cleanup: (() => void) | null;
}

interface VisualWordCandidate {
  range: Range;
  rect: DOMRect;
  axisStart: number;
  axisEnd: number;
  domIndex: number;
  wordIndex: number;
}

interface AppliedLayoutState {
  stageWidth: number;
  stageHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  gap: number;
  divisor: number;
  columnWidth: number;
  appearanceKey: string;
}

interface PendingReportEntry {
  id: number;
  operation: PendingNavigationOperation | null;
  userScroll?: boolean;
}

function isZeroRect(rect: DOMRect): boolean {
  return (
    rect.width === 0 &&
    rect.height === 0 &&
    rect.left === 0 &&
    rect.right === 0 &&
    rect.top === 0 &&
    rect.bottom === 0
  );
}

function measureTextNodeRect(node: Text, probeRange: Range): DOMRect {
  probeRange.selectNodeContents(node);
  return probeRange.getBoundingClientRect();
}

function rectsApproximatelyEqual(a: DOMRect, b: DOMRect): boolean {
  return (
    Math.abs(a.left - b.left) <= 0.5 &&
    Math.abs(a.right - b.right) <= 0.5 &&
    Math.abs(a.top - b.top) <= 0.5 &&
    Math.abs(a.bottom - b.bottom) <= 0.5
  );
}

function areRectsOnSameVisualLine(a: DOMRect, b: DOMRect): boolean {
  const minHeight = Math.min(a.height, b.height);
  if (minHeight <= 0) {
    return Math.abs(a.top - b.top) <= 1;
  }
  const overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return overlap > minHeight * 0.5;
}

function projectAxisInterval(
  rect: DOMRect,
  horizontal: boolean,
  direction: string,
): { axisStart: number; axisEnd: number } {
  if (!horizontal) {
    return { axisStart: rect.top, axisEnd: rect.bottom };
  }
  if (direction === 'rtl') {
    return { axisStart: -rect.right, axisEnd: -rect.left };
  }
  return { axisStart: rect.left, axisEnd: rect.right };
}

function projectQueryInterval(
  start: number,
  end: number,
  horizontal: boolean,
  direction: string,
): { queryStart: number; queryEnd: number } {
  if (horizontal && direction === 'rtl') {
    return { queryStart: -end, queryEnd: -start };
  }
  return { queryStart: start, queryEnd: end };
}

function lowerBoundFloat64(values: Float64Array, predicate: (value: number) => boolean): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (predicate(values[mid]!)) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  return low;
}

function compareVisualWordStart(
  a: VisualWordCandidate,
  b: VisualWordCandidate,
  horizontal: boolean,
  direction: string,
): number {
  if (horizontal) {
    if (!areRectsOnSameVisualLine(a.rect, b.rect) && a.rect.top !== b.rect.top) {
      return a.rect.top - b.rect.top;
    }
    if (a.axisStart !== b.axisStart) return a.axisStart - b.axisStart;
    if (a.rect.top !== b.rect.top) return a.rect.top - b.rect.top;
  } else {
    if (a.axisStart !== b.axisStart) return a.axisStart - b.axisStart;
    const inlineDiff =
      direction === 'rtl' ? b.rect.right - a.rect.right : a.rect.left - b.rect.left;
    if (inlineDiff !== 0) return inlineDiff;
  }
  return a.domIndex - b.domIndex || a.wordIndex - b.wordIndex;
}

function compareVisualWordEnd(
  a: VisualWordCandidate,
  b: VisualWordCandidate,
  horizontal: boolean,
  direction: string,
): number {
  if (horizontal) {
    if (!areRectsOnSameVisualLine(a.rect, b.rect)) {
      if (a.rect.bottom !== b.rect.bottom) return a.rect.bottom - b.rect.bottom;
      if (a.rect.top !== b.rect.top) return a.rect.top - b.rect.top;
    }
    if (a.axisEnd !== b.axisEnd) return a.axisEnd - b.axisEnd;
    if (a.rect.bottom !== b.rect.bottom) return a.rect.bottom - b.rect.bottom;
  } else {
    if (a.axisEnd !== b.axisEnd) return a.axisEnd - b.axisEnd;
    const inlineDiff =
      direction === 'rtl' ? b.rect.left - a.rect.left : a.rect.right - b.rect.right;
    if (inlineDiff !== 0) return inlineDiff;
  }
  return a.domIndex - b.domIndex || a.wordIndex - b.wordIndex;
}

function measureFirstWordRect(node: Text, probeRange: Range): DOMRect {
  const match = /\S+/.exec(node.data);
  if (!match) return measureTextNodeRect(node, probeRange);
  probeRange.setStart(node, match.index);
  probeRange.setEnd(node, match.index + match[0].length);
  return probeRange.getBoundingClientRect();
}

function fnv1aUpdateString(hash: number, value: string): number {
  let h = hash >>> 0;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function fnv1aUpdateNumber(hash: number, value: number): number {
  const normalized = Number.isFinite(value) ? Math.round(value * 2) : 0;
  let h = (hash ^ (normalized & 0xffff)) >>> 0;
  h = Math.imul(h, 0x01000193) >>> 0;
  h = (h ^ ((normalized >>> 16) & 0xffff)) >>> 0;
  return Math.imul(h, 0x01000193) >>> 0;
}

const PAINT_ONLY_CSS_PROPERTIES = new Set([
  'color',
  'background',
  'background-color',
  'background-image',
  'background-position',
  'background-position-x',
  'background-position-y',
  'background-repeat',
  'background-repeat-x',
  'background-repeat-y',
  'background-size',
  'background-clip',
  'background-origin',
  'background-attachment',
  'background-blend-mode',
  'outline',
  'outline-color',
  'outline-style',
  'outline-width',
  'outline-offset',
  'box-shadow',
  'text-shadow',
  'text-decoration',
  'text-decoration-line',
  'text-decoration-color',
  'text-decoration-style',
  'text-decoration-thickness',
  'text-underline-offset',
  'text-underline-position',
  'text-emphasis',
  'text-emphasis-color',
  'text-emphasis-style',
  'text-emphasis-position',
  '-webkit-text-fill-color',
  '-webkit-text-stroke-color',
  'border-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'border-block-color',
  'border-block-start-color',
  'border-block-end-color',
  'border-inline-color',
  'border-inline-start-color',
  'border-inline-end-color',
  'border-radius',
  'border-top-left-radius',
  'border-top-right-radius',
  'border-bottom-left-radius',
  'border-bottom-right-radius',
  'border-start-start-radius',
  'border-start-end-radius',
  'border-end-start-radius',
  'border-end-end-radius',
  'box-decoration-break',
  '-webkit-box-decoration-break',
  'opacity',
  'caret-color',
  'accent-color',
  'cursor',
  'pointer-events',
  'user-select',
  '-webkit-user-select',
  '-webkit-tap-highlight-color',
  'color-scheme',
  'fill',
  'stroke',
  'fill-opacity',
  'stroke-opacity',
  'z-index',
]);

const STYLE_MUTATION_TAGS = new Set(['style', 'link']);
const MEDIA_MUTATION_TAGS = new Set(['img', 'picture', 'source', 'svg', 'video', 'canvas']);

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function splitTopLevelCssList(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === delimiter && parenDepth === 0 && bracketDepth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function selectorHasIndirectLayoutCombinator(selector: string): boolean {
  const cleaned = selector
    .replace(/(["'])(?:\\.|(?!\1)[\s\S])*\1/g, '""')
    .replace(/\[[^\]]*\]/g, '[]')
    .replace(/:nth-(?:last-)?(?:child|of-type|col)\s*\([^)]*\)/gi, ':nth()');
  return /[+~]|:has\s*\(/i.test(cleaned);
}

function isPaintOnlyCssProperty(prop: string): boolean {
  return (
    PAINT_ONLY_CSS_PROPERTIES.has(prop) ||
    /^(?:background|outline|box-shadow|text-shadow|text-decoration|text-emphasis)-/.test(prop)
  );
}

function areCssDeclarationsPaintOnly(
  declarationsText: string,
  styleDecl?: CSSStyleDeclaration | null,
): boolean {
  let sawDeclaration = false;
  for (const rawDecl of splitTopLevelCssList(declarationsText, ';')) {
    const decl = rawDecl.trim();
    if (!decl) continue;
    if (decl.includes('{') || decl.includes('}')) return false;
    const colonIdx = decl.indexOf(':');
    if (colonIdx <= 0) return false;
    const prop = decl.slice(0, colonIdx).trim().toLowerCase();
    if (!isPaintOnlyCssProperty(prop)) return false;
    sawDeclaration = true;
  }
  if (!sawDeclaration && styleDecl && typeof styleDecl.length === 'number') {
    for (let i = 0; i < styleDecl.length; i += 1) {
      const prop = styleDecl[i]?.trim().toLowerCase();
      if (prop && !isPaintOnlyCssProperty(prop)) return false;
    }
  }
  return true;
}

function analyzeSelectorAndDeclarations(
  selectorText: string,
  declarationsText: string,
  styleDecl: CSSStyleDeclaration | null | undefined,
  flags: { hasTabIndexLayoutRules: boolean; hasFocusLayoutRules: boolean },
): void {
  let declarationsPaintOnly: boolean | undefined;
  for (const rawSel of splitTopLevelCssList(selectorText, ',')) {
    const sel = rawSel.trim();
    if (!sel) continue;
    const mentionsFocus = /:focus(?:-visible|-within)?(?![a-z0-9_-])/i.test(sel);
    const mentionsTabIndex = sel.toLowerCase().includes('tabindex');
    if (!mentionsFocus && !mentionsTabIndex) continue;
    declarationsPaintOnly ??= areCssDeclarationsPaintOnly(declarationsText, styleDecl);
    if (!declarationsPaintOnly || selectorHasIndirectLayoutCombinator(sel)) {
      if (mentionsTabIndex) flags.hasTabIndexLayoutRules = true;
      if (mentionsFocus) flags.hasFocusLayoutRules = true;
      if (flags.hasTabIndexLayoutRules && flags.hasFocusLayoutRules) return;
    }
  }
}

function inspectCssRuleList(
  rules: CSSRuleList,
  visitedSheets: Set<CSSStyleSheet>,
  flags: { hasTabIndexLayoutRules: boolean; hasFocusLayoutRules: boolean },
): void {
  for (let i = 0; i < rules.length; i += 1) {
    if (flags.hasTabIndexLayoutRules && flags.hasFocusLayoutRules) return;
    const rule = rules[i];
    if (!rule) continue;
    const importSheet = (rule as CSSRule & { styleSheet?: CSSStyleSheet | null }).styleSheet;
    if (importSheet && !visitedSheets.has(importSheet)) {
      visitedSheets.add(importSheet);
      if (
        !importSheet.disabled &&
        importSheet.media?.mediaText?.trim().toLowerCase() !== 'not all'
      ) {
        try {
          inspectCssRuleList(importSheet.cssRules, visitedSheets, flags);
        } catch {
          flags.hasTabIndexLayoutRules = true;
          flags.hasFocusLayoutRules = true;
          return;
        }
      }
      continue;
    }
    const childRules = (rule as CSSRule & { cssRules?: CSSRuleList | null }).cssRules;
    if (childRules && childRules.length > 0) {
      inspectCssRuleList(childRules, visitedSheets, flags);
    }
    const styleRule = rule as CSSRule & { selectorText?: string; style?: CSSStyleDeclaration };
    const rawCssText = stripCssComments(rule.cssText ?? '');
    if (typeof styleRule.selectorText === 'string') {
      const openIdx = rawCssText.indexOf('{');
      const closeIdx = rawCssText.lastIndexOf('}');
      if (openIdx < 0 || closeIdx <= openIdx) {
        analyzeSelectorAndDeclarations(
          styleRule.selectorText,
          '__invalid__',
          styleRule.style,
          flags,
        );
      } else {
        analyzeSelectorAndDeclarations(
          styleRule.selectorText,
          rawCssText.slice(openIdx + 1, closeIdx),
          styleRule.style,
          flags,
        );
      }
    } else if (!childRules && rawCssText && !rawCssText.trimStart().startsWith('@')) {
      const openIdx = rawCssText.indexOf('{');
      const closeIdx = rawCssText.lastIndexOf('}');
      if (openIdx < 0 || closeIdx <= openIdx) {
        if (/tabindex/i.test(rawCssText)) flags.hasTabIndexLayoutRules = true;
        if (/:focus/i.test(rawCssText)) flags.hasFocusLayoutRules = true;
      } else {
        analyzeSelectorAndDeclarations(
          rawCssText.slice(0, openIdx),
          rawCssText.slice(openIdx + 1, closeIdx),
          undefined,
          flags,
        );
      }
    }
  }
}

function inspectRawCssBlock(
  cssText: string,
  flags: { hasTabIndexLayoutRules: boolean; hasFocusLayoutRules: boolean },
): void {
  let cursor = 0;
  while (cursor < cssText.length) {
    if (flags.hasTabIndexLayoutRules && flags.hasFocusLayoutRules) return;
    let openIdx = -1;
    let quote: string | null = null;
    for (let i = cursor; i < cssText.length; i += 1) {
      const ch = cssText[i]!;
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '{') {
        openIdx = i;
        break;
      }
    }
    if (openIdx < 0) break;
    const prelude = cssText.slice(cursor, openIdx).trim();
    let depth = 1;
    let closeIdx = -1;
    let hasInnerBraces = false;
    quote = null;
    for (let i = openIdx + 1; i < cssText.length; i += 1) {
      const ch = cssText[i]!;
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '{') {
        depth += 1;
        hasInnerBraces = true;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    if (closeIdx < 0) {
      if (/tabindex/i.test(cssText.slice(cursor))) flags.hasTabIndexLayoutRules = true;
      if (/:focus/i.test(cssText.slice(cursor))) flags.hasFocusLayoutRules = true;
      return;
    }
    const body = cssText.slice(openIdx + 1, closeIdx);
    if (prelude.startsWith('@')) {
      if (hasInnerBraces) inspectRawCssBlock(body, flags);
    } else {
      analyzeSelectorAndDeclarations(prelude, body, undefined, flags);
    }
    cursor = closeIdx + 1;
  }
}

function computeStyleSheetsMetaHash(doc: Document): number {
  let hash = 0x811c9dc5;
  const sheets = doc.styleSheets;
  if (!sheets) return hash;
  hash = fnv1aUpdateNumber(hash, sheets.length);
  for (let i = 0; i < sheets.length; i += 1) {
    const sheet = sheets[i];
    if (!sheet) continue;
    hash = fnv1aUpdateNumber(hash, sheet.disabled ? 1 : 0);
    hash = fnv1aUpdateString(hash, sheet.media?.mediaText ?? '');
    try {
      hash = fnv1aUpdateNumber(hash, sheet.cssRules?.length ?? 0);
    } catch {
      const ownerTextLen = (sheet.ownerNode as Element | null)?.textContent?.length ?? -1;
      hash = fnv1aUpdateNumber(hash, ownerTextLen);
    }
  }
  return hash;
}

function documentStylesMentionTabIndex(doc: Document): boolean {
  const visitedOwners = new Set<Node>();
  const sheets = doc.styleSheets;
  if (sheets) {
    for (let i = 0; i < sheets.length; i += 1) {
      const sheet = sheets[i];
      if (!sheet) continue;
      const ownerEl = sheet.ownerNode as Element | null;
      if (ownerEl) visitedOwners.add(ownerEl);
      if (isInternalReaderStyleElement(ownerEl)) continue;
      if (sheet.disabled || sheet.media?.mediaText?.trim().toLowerCase() === 'not all') continue;
      try {
        const rules = sheet.cssRules;
        for (let r = 0; r < rules.length; r += 1) {
          if (rules[r]?.cssText?.toLowerCase().includes('tabindex')) return true;
        }
      } catch {
        return true;
      }
    }
  }
  const styleElements = doc.getElementsByTagName('style');
  for (let i = 0; i < styleElements.length; i += 1) {
    const styleEl = styleElements[i];
    if (!styleEl || visitedOwners.has(styleEl) || isInternalReaderStyleElement(styleEl)) continue;
    if (
      (styleEl as HTMLStyleElement).disabled ||
      styleEl.getAttribute('media')?.trim().toLowerCase() === 'not all'
    ) {
      continue;
    }
    if (styleEl.textContent?.toLowerCase().includes('tabindex')) return true;
  }
  return false;
}

function computeDocumentStyleRuleFlags(doc: Document): {
  hasTabIndexLayoutRules: boolean;
  hasFocusLayoutRules: boolean;
} {
  const flags = { hasTabIndexLayoutRules: false, hasFocusLayoutRules: false };
  const visitedSheets = new Set<CSSStyleSheet>();
  const visitedOwners = new Set<Node>();
  const sheets = doc.styleSheets;
  if (sheets) {
    for (let i = 0; i < sheets.length; i += 1) {
      if (flags.hasTabIndexLayoutRules && flags.hasFocusLayoutRules) return flags;
      const sheet = sheets[i];
      if (!sheet) continue;
      const ownerEl = sheet.ownerNode as Element | null;
      if (ownerEl) visitedOwners.add(ownerEl);
      if (isInternalReaderStyleElement(ownerEl)) continue;
      if (sheet.disabled || sheet.media?.mediaText?.trim().toLowerCase() === 'not all') continue;
      visitedSheets.add(sheet);
      try {
        inspectCssRuleList(sheet.cssRules, visitedSheets, flags);
      } catch {
        return { hasTabIndexLayoutRules: true, hasFocusLayoutRules: true };
      }
    }
  }
  const styleElements = doc.getElementsByTagName('style');
  for (let i = 0; i < styleElements.length; i += 1) {
    if (flags.hasTabIndexLayoutRules && flags.hasFocusLayoutRules) return flags;
    const styleEl = styleElements[i];
    if (!styleEl || visitedOwners.has(styleEl) || isInternalReaderStyleElement(styleEl)) continue;
    if (
      (styleEl as HTMLStyleElement).disabled ||
      styleEl.getAttribute('media')?.trim().toLowerCase() === 'not all'
    ) {
      continue;
    }
    const stripped = stripCssComments(styleEl.textContent ?? '');
    if (!/tabindex|:focus/i.test(stripped)) continue;
    inspectRawCssBlock(stripped, flags);
  }
  return flags;
}

function nodeListTouchesTags(nodes: NodeList, tagNames: ReadonlySet<string>): boolean {
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (!node || node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as Element;
    if (tagNames.has(el.localName.toLowerCase())) return true;
    for (const tag of tagNames) {
      if (el.getElementsByTagName(tag).length > 0) return true;
    }
  }
  return false;
}

function hasRunningDocumentAnimations(doc: Document): boolean {
  const animatable = doc as Document & {
    getAnimations?: (() => Array<{ playState?: string }>) | undefined;
  };
  if (typeof animatable.getAnimations !== 'function') return false;
  try {
    return animatable.getAnimations().some((animation) => animation?.playState === 'running');
  } catch {
    return false;
  }
}

function isPassageBlockElement(element: Element): boolean {
  return PASSAGE_BLOCK_TAGS.has(element.localName);
}

function readNonEmptyBoundingRect(element: Element): DOMRect | null {
  if (typeof element.getBoundingClientRect !== 'function') return null;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0 ? rect : null;
}

function computeHorizontalBoxBorders(element: Element, win: Window): number {
  const style = win.getComputedStyle(element);
  return (
    (Number.parseFloat(style.paddingRight) || 0) +
    (Number.parseFloat(style.paddingLeft) || 0) +
    (Number.parseFloat(style.marginRight) || 0) +
    (Number.parseFloat(style.marginLeft) || 0) +
    (Number.parseFloat(style.borderRightWidth) || 0) +
    (Number.parseFloat(style.borderLeftWidth) || 0)
  );
}

export function measureClampedContentsTextWidth(contents: {
  document?: Document | null;
  content?: HTMLElement | null;
  window?: Window | null;
}): number {
  const doc = contents.document;
  const content = contents.content ?? doc?.body ?? null;
  if (!doc || !content) return 0;
  const win = contents.window ?? doc.defaultView ?? window;
  const borderWidth = computeHorizontalBoxBorders(content, win);

  const clipContainers = new Set<Element>();
  for (const element of content.querySelectorAll('*')) {
    const overflowX = win.getComputedStyle(element).overflowX;
    if (HORIZONTAL_CLIP_OVERFLOWS.has(overflowX)) {
      clipContainers.add(element);
    }
  }

  let rawWidth: number;
  if (clipContainers.size === 0) {
    const range = doc.createRange();
    range.selectNodeContents(content);
    rawWidth = range.getBoundingClientRect().width;
  } else {
    const ancestors = new Set<Element>([content]);
    for (const clip of clipContainers) {
      for (
        let parent = clip.parentElement;
        parent && parent !== content;
        parent = parent.parentElement
      ) {
        ancestors.add(parent);
      }
    }

    let minLeft = Number.POSITIVE_INFINITY;
    let maxRight = Number.NEGATIVE_INFINITY;
    const includeRect = (rect: DOMRect | DOMRectReadOnly) => {
      if (rect.width <= 0 && rect.height <= 0) return;
      if (rect.left < minLeft) minLeft = rect.left;
      if (rect.right > maxRight) maxRight = rect.right;
    };
    const range = doc.createRange();
    const visitChildren = (parent: Element) => {
      let runStart: ChildNode | null = null;
      let runEnd: ChildNode | null = null;
      const flushRun = () => {
        if (!runStart || !runEnd) return;
        range.setStartBefore(runStart);
        range.setEndAfter(runEnd);
        includeRect(range.getBoundingClientRect());
        runStart = null;
        runEnd = null;
      };
      for (const child of parent.childNodes) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          const childElement = child as Element;
          if (clipContainers.has(childElement)) {
            flushRun();
            includeRect(childElement.getBoundingClientRect());
            continue;
          }
          if (ancestors.has(childElement)) {
            flushRun();
            visitChildren(childElement);
            continue;
          }
        }
        if (!runStart) runStart = child;
        runEnd = child;
      }
      flushRun();
    };
    visitChildren(content);
    rawWidth = maxRight > minLeft ? maxRight - minLeft : 0;
  }

  return Math.round(rawWidth + borderWidth);
}

const epubContentsClass = (
  ePub as unknown as {
    Contents?: {
      prototype?: {
        textWidth?: (this: Contents) => number;
      };
    };
  }
).Contents;
function clampedContentsTextWidth(this: Contents): number {
  return measureClampedContentsTextWidth(
    this as unknown as {
      document?: Document | null;
      content?: HTMLElement | null;
      window?: Window | null;
    },
  );
}
if (epubContentsClass?.prototype) {
  epubContentsClass.prototype.textWidth = clampedContentsTextWidth;
}

function createEpubElement<K extends keyof HTMLElementTagNameMap>(
  document: Document,
  tagName: K,
): HTMLElementTagNameMap[K] {
  const namespace = document.documentElement?.namespaceURI;
  return (
    namespace ? document.createElementNS(namespace, tagName) : document.createElement(tagName)
  ) as HTMLElementTagNameMap[K];
}

function isSameOriginBlobUrl(value: string, baseURI?: string): boolean {
  if (!value.toLowerCase().startsWith('blob:')) return false;
  const inner = value.slice(5).trim();
  if (inner.toLowerCase().startsWith('nodedata:')) return true;
  try {
    const innerUrl = new URL(inner);
    const normalizedBase = baseURI?.toLowerCase().startsWith('blob:') ? baseURI.slice(5) : baseURI;
    const reference =
      normalizedBase &&
      !normalizedBase.startsWith('about:') &&
      !normalizedBase.toLowerCase().startsWith('nodedata:')
        ? new URL(normalizedBase)
        : typeof window !== 'undefined'
          ? new URL(window.location.href)
          : null;
    if (['capacitor:', 'ionic:', 'file:'].includes(innerUrl.protocol)) {
      return reference
        ? innerUrl.protocol === reference.protocol && innerUrl.host === reference.host
        : ['localhost', ''].includes(innerUrl.hostname);
    }
    if (!['http:', 'https:'].includes(innerUrl.protocol)) return false;
    if (reference && reference.origin !== 'null' && innerUrl.origin === reference.origin) {
      return true;
    }
    return ['localhost', '127.0.0.1', '[::1]'].includes(innerUrl.hostname);
  } catch {
    return false;
  }
}

function captureDocumentLayoutSignature(
  doc: Document,
  root: Element,
  sectionCache: CachedSectionTextNodes,
): string {
  sectionCache.drainMutations?.();
  let hash = 0x811c9dc5;
  const docEl = doc.documentElement as HTMLElement | null;
  const rootEl = root as HTMLElement;
  if (docEl) {
    hash = fnv1aUpdateNumber(hash, docEl.clientWidth || 0);
    hash = fnv1aUpdateNumber(hash, docEl.clientHeight || 0);
    hash = fnv1aUpdateNumber(hash, docEl.scrollWidth || 0);
    hash = fnv1aUpdateNumber(hash, docEl.scrollHeight || 0);
    hash = fnv1aUpdateNumber(hash, docEl.offsetWidth || 0);
    hash = fnv1aUpdateNumber(hash, docEl.offsetHeight || 0);
  }
  hash = fnv1aUpdateNumber(hash, rootEl.clientWidth || 0);
  hash = fnv1aUpdateNumber(hash, rootEl.clientHeight || 0);
  hash = fnv1aUpdateNumber(hash, rootEl.scrollWidth || 0);
  hash = fnv1aUpdateNumber(hash, rootEl.scrollHeight || 0);
  hash = fnv1aUpdateNumber(hash, rootEl.offsetWidth || 0);
  hash = fnv1aUpdateNumber(hash, rootEl.offsetHeight || 0);

  const win = doc.defaultView;
  if (win) {
    hash = fnv1aUpdateNumber(hash, win.innerWidth || 0);
    hash = fnv1aUpdateNumber(hash, win.innerHeight || 0);
    hash = fnv1aUpdateNumber(hash, (win.devicePixelRatio || 1) * 100);
    hash = fnv1aUpdateString(hash, win.location?.hash ?? '');
  }

  const fonts = (doc as Document & { fonts?: { status?: string; size?: number } }).fonts;
  if (fonts) {
    hash = fnv1aUpdateString(hash, fonts.status ?? '');
    hash = fnv1aUpdateNumber(hash, fonts.size ?? 0);
  }

  hash = fnv1aUpdateNumber(hash, sectionCache.styleRevision);
  hash = fnv1aUpdateNumber(hash, computeStyleSheetsMetaHash(doc));
  hash = fnv1aUpdateNumber(hash, sectionCache.imageRevision);

  return hash.toString(36);
}

function collectEligibleSectionTextNodes(doc: Document, root: Element): Text[] {
  const nodes: Text[] = [];
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node: Node): number {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const element = node as Element;
        if (
          SKIPPED_TEXT_PARENTS.has(element.localName.toLowerCase()) ||
          element.hasAttribute('hidden')
        ) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_SKIP;
      }
      return (node as Text).data.trim().length > 0
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT;
    },
  });

  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    nodes.push(current as Text);
  }
  return nodes;
}

function buildSectionVisualIndex(
  nodes: Text[],
  horizontal: boolean,
  direction: string,
  pageSpan: number,
  layoutSignature: string,
  probeRange: Range,
): SectionVisualIndex {
  const entries: VisualTextNodeEntry[] = [];
  for (let domIndex = 0; domIndex < nodes.length; domIndex += 1) {
    const node = nodes[domIndex]!;
    const rect = measureTextNodeRect(node, probeRange);
    if (isZeroRect(rect)) continue;
    const { axisStart, axisEnd } = projectAxisInterval(rect, horizontal, direction);
    entries.push({ node, domIndex, rect, axisStart, axisEnd });
  }

  let isDomMonotone = true;
  for (let i = 1; i < entries.length; i += 1) {
    const prev = entries[i - 1]!;
    const curr = entries[i]!;
    if (pageSpan > 0) {
      const prevStartCol = Math.floor((prev.axisStart + 0.5) / pageSpan);
      const prevEndCol = Math.floor(Math.max(prev.axisStart, prev.axisEnd - 0.5) / pageSpan);
      const currStartCol = Math.floor((curr.axisStart + 0.5) / pageSpan);
      const currEndCol = Math.floor(Math.max(curr.axisStart, curr.axisEnd - 0.5) / pageSpan);
      if (
        currStartCol < prevStartCol ||
        currEndCol < prevEndCol ||
        currStartCol < prevEndCol ||
        (horizontal && currStartCol <= prevEndCol && curr.rect.bottom <= prev.rect.top)
      ) {
        isDomMonotone = false;
        break;
      }
      if (
        prevStartCol === prevEndCol &&
        currStartCol === currEndCol &&
        prevStartCol === currStartCol
      ) {
        if (horizontal) {
          if (areRectsOnSameVisualLine(prev.rect, curr.rect)) {
            if (
              curr.axisStart < prev.axisEnd - 0.5 ||
              Math.abs(curr.rect.bottom - prev.rect.bottom) >
                Math.max(prev.rect.height, curr.rect.height) * 0.5 + 2
            ) {
              isDomMonotone = false;
              break;
            }
          } else if (curr.rect.top < prev.rect.bottom - 0.5) {
            isDomMonotone = false;
            break;
          }
        } else if (curr.axisStart < prev.axisEnd - 0.5) {
          isDomMonotone = false;
          break;
        }
      } else if (
        prevStartCol === prevEndCol &&
        prevEndCol === currStartCol &&
        currEndCol > currStartCol
      ) {
        const currFirstWordRect = measureFirstWordRect(curr.node, probeRange);
        if (!isZeroRect(currFirstWordRect)) {
          if (horizontal) {
            if (areRectsOnSameVisualLine(prev.rect, currFirstWordRect)) {
              const currFirstAxis = projectAxisInterval(currFirstWordRect, horizontal, direction);
              if (currFirstAxis.axisStart < prev.axisEnd - 0.5) {
                isDomMonotone = false;
                break;
              }
            } else if (currFirstWordRect.top < prev.rect.bottom - 0.5) {
              isDomMonotone = false;
              break;
            }
          } else {
            const currFirstAxis = projectAxisInterval(currFirstWordRect, horizontal, direction);
            if (currFirstAxis.axisStart < prev.axisEnd - 0.5) {
              isDomMonotone = false;
              break;
            }
          }
        }
      }
    } else {
      if (curr.axisStart < prev.axisEnd - 0.5) {
        isDomMonotone = false;
        break;
      }
      if (horizontal && !areRectsOnSameVisualLine(prev.rect, curr.rect)) {
        if (curr.rect.top < prev.rect.bottom - 0.5) {
          isDomMonotone = false;
          break;
        }
      }
    }
  }

  const sortedEntries = [...entries].sort(
    (a, b) => a.axisStart - b.axisStart || a.domIndex - b.domIndex,
  );
  const count = sortedEntries.length;
  const sortedAxisStarts = new Float64Array(count);
  const sortedAxisEnds = new Float64Array(count);
  const prefixMaxEnds = new Float64Array(count);
  let runningMaxEnd = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < count; i += 1) {
    const entry = sortedEntries[i]!;
    sortedAxisStarts[i] = entry.axisStart;
    sortedAxisEnds[i] = entry.axisEnd;
    if (entry.axisEnd > runningMaxEnd) {
      runningMaxEnd = entry.axisEnd;
    }
    prefixMaxEnds[i] = runningMaxEnd;
  }

  return {
    horizontal,
    direction,
    pageSpan,
    layoutSignature,
    entries,
    sortedEntries,
    sortedAxisStarts,
    sortedAxisEnds,
    prefixMaxEnds,
    isDomMonotone,
  };
}

function splitUntrimmedTextNodeIntoRanges(node: Node, splitter?: string): Range[] {
  const doc = node.ownerDocument;
  if (!doc) return [];
  if (node.nodeType !== Node.TEXT_NODE) {
    const range = doc.createRange();
    range.selectNodeContents(node);
    return [range];
  }

  const text = node.textContent ?? '';
  const ranges: Range[] = [];

  if (splitter === undefined) {
    const wordPattern = /\S+/g;
    let match: RegExpExecArray | null;
    while ((match = wordPattern.exec(text)) !== null) {
      const range = doc.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      ranges.push(range);
    }
  } else if (splitter.length > 0) {
    let pos = text.indexOf(splitter);
    if (pos === -1) {
      const range = doc.createRange();
      range.selectNodeContents(node);
      return [range];
    }
    let segmentStart = 0;
    while (pos !== -1) {
      if (pos > segmentStart) {
        const range = doc.createRange();
        range.setStart(node, segmentStart);
        range.setEnd(node, pos);
        ranges.push(range);
      }
      segmentStart = pos + splitter.length;
      pos = text.indexOf(splitter, segmentStart);
    }
    if (segmentStart < text.length) {
      const range = doc.createRange();
      range.setStart(node, segmentStart);
      range.setEnd(node, text.length);
      ranges.push(range);
    }
  }

  if (ranges.length === 0) {
    const range = doc.createRange();
    range.selectNodeContents(node);
    return [range];
  }
  return ranges;
}

function lowerBoundRanges(ranges: Range[], predicate: (rect: DOMRect) => boolean): number {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (predicate(ranges[mid]!.getBoundingClientRect())) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  return low;
}

function findTextStartRangeBinary(
  node: Node,
  start: number,
  end: number,
  horizontal: boolean,
  direction: string,
  splitter?: string,
): Range {
  const ranges = splitUntrimmedTextNodeIntoRanges(node, splitter);
  if (ranges.length <= 1) return ranges[0]!;

  if (horizontal && direction === 'ltr') {
    const idx = lowerBoundRanges(ranges, (rect) => rect.left >= start);
    if (idx < ranges.length) return ranges[idx]!;
    const last = ranges[ranges.length - 1]!;
    return last.getBoundingClientRect().right > start ? last : ranges[0]!;
  }
  if (horizontal && direction === 'rtl') {
    const idx = lowerBoundRanges(ranges, (rect) => rect.right <= end);
    return idx < ranges.length ? ranges[idx]! : ranges[0]!;
  }
  const idx = lowerBoundRanges(ranges, (rect) => rect.top >= start);
  return idx < ranges.length ? ranges[idx]! : ranges[0]!;
}

function findTextEndRangeBinary(
  node: Node,
  start: number,
  end: number,
  horizontal: boolean,
  direction: string,
  splitter?: string,
): Range {
  const ranges = splitUntrimmedTextNodeIntoRanges(node, splitter);
  if (ranges.length <= 1) return ranges[0]!;

  if (horizontal && direction === 'ltr') {
    const idx = lowerBoundRanges(ranges, (rect) =>
      end > start ? rect.left >= end : rect.left > end,
    );
    return ranges[Math.max(0, idx - 1)]!;
  }
  if (horizontal && direction === 'rtl') {
    const idx = lowerBoundRanges(ranges, (rect) =>
      end > start ? rect.right <= start : rect.right < start,
    );
    return ranges[Math.max(0, idx - 1)]!;
  }
  const idx = lowerBoundRanges(ranges, (rect) => (end > start ? rect.top >= end : rect.top > end));
  return ranges[Math.max(0, idx - 1)]!;
}

function extractFragmentParts(
  href: string | null | undefined,
): { decoded: string; raw: string } | null {
  if (!href) return null;
  const hashIndex = href.indexOf('#');
  if (hashIndex < 0) return null;
  const raw = href.slice(hashIndex + 1);
  if (!raw) return null;
  try {
    return { decoded: decodeURIComponent(raw), raw };
  } catch {
    return { decoded: raw, raw };
  }
}

function findFragmentElement(
  doc: Document,
  fragment: { decoded: string; raw: string },
): HTMLElement | null {
  const byDecoded = doc.getElementById(fragment.decoded) as HTMLElement | null;
  if (byDecoded) return byDecoded;
  if (fragment.raw !== fragment.decoded) {
    const byRaw = doc.getElementById(fragment.raw) as HTMLElement | null;
    if (byRaw) return byRaw;
  }
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    const named = doc.querySelector<HTMLElement>(`a[name="${CSS.escape(fragment.decoded)}"]`);
    if (named) return named;
  }
  return null;
}

function normalizePassageText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function findDocumentAnchor(doc: Document, id: string): Element | null {
  if (!id) return null;
  const byId = doc.getElementById?.(id) ?? null;
  if (byId) return byId;
  if (typeof doc.querySelectorAll === 'function') {
    for (const anchor of doc.querySelectorAll('a[name]')) {
      if (anchor.getAttribute('name') === id) return anchor;
    }
  }
  return null;
}

function isElementAtOrBeforePoint(
  element: Element,
  container: Node,
  offset: number,
  inclusiveAtTarget: boolean,
): boolean {
  if (element === container) {
    return inclusiveAtTarget || offset > 0;
  }
  if (
    container.nodeType === Node.ELEMENT_NODE ||
    container.nodeType === Node.DOCUMENT_NODE ||
    container.nodeType === Node.DOCUMENT_FRAGMENT_NODE
  ) {
    const children = container.childNodes;
    if (offset < children.length) {
      const child = children[offset]!;
      if (child === element) return inclusiveAtTarget;
      const position = element.compareDocumentPosition(child);
      if ((position & Node.DOCUMENT_POSITION_DISCONNECTED) !== 0) return false;
      if ((position & Node.DOCUMENT_POSITION_CONTAINED_BY) !== 0) return true;
      return (position & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    }
    if (container.contains(element)) return true;
  }
  const position = element.compareDocumentPosition(container);
  if ((position & Node.DOCUMENT_POSITION_DISCONNECTED) !== 0) return false;
  if ((position & Node.DOCUMENT_POSITION_CONTAINS) !== 0) return false;
  return (position & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

function extractCfiStepIds(cfi: string): string[] {
  if (!cfi.startsWith('epubcfi(')) return [];
  const inner = cfi.slice(8, cfi.endsWith(')') ? -1 : undefined);
  const bangIndex = inner.indexOf('!');
  const contentPath = bangIndex >= 0 ? inner.slice(bangIndex + 1) : inner;
  const parts = contentPath.split(',');
  const startPath = parts.length >= 3 ? `${parts[0]}${parts[1]}` : contentPath;
  const ids: string[] = [];
  const pattern = /\[([^[\]]+)\]/g;
  for (let match = pattern.exec(startPath); match !== null; match = pattern.exec(startPath)) {
    const rawId = match[1]?.trim();
    if (!rawId) continue;
    const cleanId = rawId.split(';', 1)[0]?.trim() ?? '';
    if (!cleanId) continue;
    const decoded = safeDecodeEpubPath(cleanId.replace(/\^(.)/g, '$1')).trim();
    if (decoded && !ids.includes(decoded)) ids.push(decoded);
  }
  return ids;
}

function mergeCfiRange(startCfi: string, endCfi?: string | null): string {
  if (!endCfi || startCfi === endCfi) return startCfi;
  if (
    !startCfi.startsWith('epubcfi(') ||
    !startCfi.endsWith(')') ||
    !endCfi.startsWith('epubcfi(') ||
    !endCfi.endsWith(')')
  ) {
    return startCfi;
  }
  const startParts = startCfi.slice(8, -1).split('!');
  const endParts = endCfi.slice(8, -1).split('!');
  if (startParts.length !== 2 || endParts.length !== 2) return startCfi;
  const [startBase, startPath] = startParts;
  const [endBase, endPath] = endParts;
  if (
    !startBase ||
    startBase !== endBase ||
    !startPath ||
    !endPath ||
    startPath.includes(',') ||
    endPath.includes(',')
  ) {
    return startCfi;
  }
  const startSteps = startPath.split('/').filter(Boolean);
  const endSteps = endPath.split('/').filter(Boolean);
  if (startSteps.length === 0 || endSteps.length === 0) return startCfi;
  let commonLength = 0;
  while (
    commonLength < startSteps.length - 1 &&
    commonLength < endSteps.length - 1 &&
    startSteps[commonLength] === endSteps[commonLength]
  ) {
    commonLength += 1;
  }
  const common = commonLength > 0 ? `/${startSteps.slice(0, commonLength).join('/')}` : '';
  const startRel = `/${startSteps.slice(commonLength).join('/')}`;
  const endRel = `/${endSteps.slice(commonLength).join('/')}`;
  return `epubcfi(${startBase}!${common},${startRel},${endRel})`;
}

function hasUnsafeControl(value: string): boolean {
  return UNSAFE_CONTROL_CHARACTER.test(value);
}

function decodedReference(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || hasUnsafeControl(trimmed)) return null;
  if (!trimmed.includes('%')) return trimmed;
  try {
    const decoded = decodeURIComponent(trimmed).trim();
    return hasUnsafeControl(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

function isSafeEpubReference(
  value: string,
  kind: EpubReferenceKind,
  baseURI?: string | undefined,
): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^data:/i.test(trimmed)) {
    if (kind === 'resource') {
      return SAFE_DATA_IMAGE.test(trimmed) || SAFE_DATA_FONT.test(trimmed);
    }
    if (kind === 'media') {
      return SAFE_DATA_MEDIA.test(trimmed);
    }
    return kind === 'stylesheet' && decodeDataStylesheet(trimmed) !== null;
  }
  const decoded = decodedReference(trimmed);
  if (!decoded) return false;
  if (decoded.startsWith('#')) return true;
  if (kind !== 'link' && decoded.toLowerCase().startsWith('blob:')) {
    return isSameOriginBlobUrl(decoded, baseURI);
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(decoded)) return false;
  if (decoded.startsWith('/') || decoded.startsWith('\\')) return false;
  return true;
}

const REWRITABLE_DOM_ASSET_ATTRIBUTES = new Set([
  'background',
  'data',
  'href',
  'poster',
  'src',
  'xlink:href',
]);

function sanitizeSrcset(
  value: string,
  baseURI?: string | undefined,
  rewriteUrl?: ((url: string) => string) | undefined,
): string | null {
  const candidates = value
    .split(',')
    .map((candidate) => candidate.trim())
    .filter(Boolean)
    .map((candidate) => {
      const match = candidate.match(/^(\S+)(?:\s+(.+))?$/);
      if (!match?.[1] || !isSafeEpubReference(match[1], 'resource', baseURI)) return null;
      const resolvedUrl = rewriteUrl ? rewriteUrl(match[1]) : match[1];
      if (!isSafeEpubReference(resolvedUrl, 'resource', baseURI)) return null;
      return match[2] ? `${resolvedUrl} ${match[2]}` : resolvedUrl;
    })
    .filter((candidate): candidate is string => candidate !== null);
  return candidates.length ? candidates.join(', ') : null;
}

type CssTokenType =
  | 'at-keyword'
  | 'bad-string'
  | 'bad-url'
  | 'brace-close'
  | 'brace-open'
  | 'cdc'
  | 'cdo'
  | 'comma'
  | 'comment'
  | 'function'
  | 'ident'
  | 'other'
  | 'paren-close'
  | 'paren-open'
  | 'semicolon'
  | 'string'
  | 'url'
  | 'whitespace';

interface CssToken {
  type: CssTokenType;
  value: string;
  raw: string;
}

function preprocessCssInput(raw: string): string {
  return raw.replace(/\r\n|\r|\f/g, '\n').replaceAll('\0', '\uFFFD');
}

function isCssWhitespace(character: string | undefined): boolean {
  return character === ' ' || character === '\t' || character === '\n';
}

function isHexDigitCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function isIdentStartCode(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f ||
    code >= 0x80
  );
}

function isIdentCode(code: number): boolean {
  return isIdentStartCode(code) || (code >= 0x30 && code <= 0x39) || code === 0x2d;
}

function isNonPrintableCssCode(code: number): boolean {
  return code <= 0x08 || code === 0x0b || (code >= 0x0e && code <= 0x1f) || code === 0x7f;
}

function isValidCssEscape(input: string, index: number): boolean {
  return input[index] === '\\' && input[index + 1] !== '\n';
}

function wouldStartCssIdent(input: string, index: number): boolean {
  if (index >= input.length) return false;
  const first = input.charCodeAt(index);
  if (first === 0x2d) {
    if (index + 1 >= input.length) return false;
    const second = input.charCodeAt(index + 1);
    return isIdentStartCode(second) || second === 0x2d || isValidCssEscape(input, index + 1);
  }
  if (isIdentStartCode(first)) return true;
  if (first === 0x5c) return isValidCssEscape(input, index);
  return false;
}

function consumeCssEscapedCodePoint(
  input: string,
  slashIndex: number,
): { value: string; next: number } {
  let cursor = slashIndex + 1;
  if (cursor >= input.length) return { value: '\uFFFD', next: cursor };
  const firstCode = input.charCodeAt(cursor);
  if (isHexDigitCode(firstCode)) {
    let hexEnd = cursor + 1;
    while (
      hexEnd < input.length &&
      hexEnd - cursor < 6 &&
      isHexDigitCode(input.charCodeAt(hexEnd))
    ) {
      hexEnd += 1;
    }
    const codePoint = Number.parseInt(input.slice(cursor, hexEnd), 16);
    cursor = hexEnd;
    if (isCssWhitespace(input[cursor])) cursor += 1;
    if (
      !Number.isFinite(codePoint) ||
      codePoint === 0 ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
      codePoint > 0x10ffff
    ) {
      return { value: '\uFFFD', next: cursor };
    }
    return { value: String.fromCodePoint(codePoint), next: cursor };
  }
  const codePoint = input.codePointAt(cursor)!;
  const step = codePoint > 0xffff ? 2 : 1;
  return { value: String.fromCodePoint(codePoint), next: cursor + step };
}

function consumeCssIdentSequence(
  input: string,
  startIndex: number,
): { value: string; next: number } {
  let cursor = startIndex;
  let value = '';
  while (cursor < input.length) {
    if (isValidCssEscape(input, cursor)) {
      const escaped = consumeCssEscapedCodePoint(input, cursor);
      value += escaped.value;
      cursor = escaped.next;
      continue;
    }
    const codePoint = input.codePointAt(cursor)!;
    if (!isIdentCode(codePoint)) break;
    value += String.fromCodePoint(codePoint);
    cursor += codePoint > 0xffff ? 2 : 1;
  }
  return { value, next: cursor };
}

function consumeCssStringToken(
  input: string,
  quoteIndex: number,
): { token: CssToken; next: number } {
  const quote = input[quoteIndex]!;
  let cursor = quoteIndex + 1;
  let value = '';
  while (cursor < input.length) {
    const ch = input[cursor]!;
    if (ch === quote) {
      cursor += 1;
      return {
        token: { type: 'string', value, raw: input.slice(quoteIndex, cursor) },
        next: cursor,
      };
    }
    if (ch === '\n') {
      return {
        token: { type: 'bad-string', value: '', raw: input.slice(quoteIndex, cursor) },
        next: cursor,
      };
    }
    if (ch === '\\') {
      if (cursor + 1 >= input.length) {
        cursor += 1;
        break;
      }
      if (input[cursor + 1] === '\n') {
        cursor += 2;
        continue;
      }
      const escaped = consumeCssEscapedCodePoint(input, cursor);
      value += escaped.value;
      cursor = escaped.next;
      continue;
    }
    value += ch;
    cursor += 1;
  }
  return {
    token: { type: 'string', value, raw: input.slice(quoteIndex, cursor) },
    next: cursor,
  };
}

function consumeBadCssUrlRemnants(input: string, startIndex: number): number {
  let cursor = startIndex;
  while (cursor < input.length) {
    if (isValidCssEscape(input, cursor)) {
      cursor = consumeCssEscapedCodePoint(input, cursor).next;
    } else if (input[cursor] === ')') {
      return cursor + 1;
    } else {
      cursor += 1;
    }
  }
  return cursor;
}

function consumeCssUrlToken(
  input: string,
  afterOpenParenIndex: number,
  tokenStartIndex: number,
): { token: CssToken; next: number } {
  let cursor = afterOpenParenIndex;
  while (cursor < input.length && isCssWhitespace(input[cursor])) cursor += 1;
  let value = '';
  while (cursor < input.length) {
    const ch = input[cursor]!;
    const code = input.charCodeAt(cursor);
    if (ch === ')') {
      cursor += 1;
      return {
        token: { type: 'url', value, raw: input.slice(tokenStartIndex, cursor) },
        next: cursor,
      };
    }
    if (isCssWhitespace(ch)) {
      while (cursor < input.length && isCssWhitespace(input[cursor])) cursor += 1;
      if (cursor >= input.length) {
        return {
          token: { type: 'url', value, raw: input.slice(tokenStartIndex, cursor) },
          next: cursor,
        };
      }
      if (input[cursor] === ')') {
        cursor += 1;
        return {
          token: { type: 'url', value, raw: input.slice(tokenStartIndex, cursor) },
          next: cursor,
        };
      }
      cursor = consumeBadCssUrlRemnants(input, cursor);
      return {
        token: { type: 'bad-url', value: '', raw: input.slice(tokenStartIndex, cursor) },
        next: cursor,
      };
    }
    if (ch === '"' || ch === "'" || ch === '(' || isNonPrintableCssCode(code)) {
      cursor = consumeBadCssUrlRemnants(input, cursor + 1);
      return {
        token: { type: 'bad-url', value: '', raw: input.slice(tokenStartIndex, cursor) },
        next: cursor,
      };
    }
    if (ch === '\\') {
      if (isValidCssEscape(input, cursor)) {
        const escaped = consumeCssEscapedCodePoint(input, cursor);
        value += escaped.value;
        cursor = escaped.next;
        continue;
      }
      cursor = consumeBadCssUrlRemnants(input, cursor + 1);
      return {
        token: { type: 'bad-url', value: '', raw: input.slice(tokenStartIndex, cursor) },
        next: cursor,
      };
    }
    value += ch;
    cursor += 1;
  }
  return {
    token: { type: 'url', value, raw: input.slice(tokenStartIndex, cursor) },
    next: cursor,
  };
}

/**
 * Tokenizes CSS per W3C CSS Syntax Module Level 3 (§3.3 + §4) so escaped function names
 * (`\75 rl`), escaped at-keywords (`@\69 mport`), escaped URL schemes (`ht\74ps\3a //`),
 * string line continuations, and string vs. comment boundaries are normalized before
 * applying the EPUB resource allowlist.
 */
function tokenizeCss(
  rawInput: string,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
): CssToken[] {
  consumeCssInputBudget(rawInput, budget);
  const input = preprocessCssInput(rawInput);
  const tokens: CssToken[] = [];
  let cursor = 0;

  while (cursor < input.length) {
    consumeCssWorkBudget(budget);
    const ch = input[cursor]!;
    if (ch === '/' && input[cursor + 1] === '*') {
      const closeIndex = input.indexOf('*/', cursor + 2);
      const next = closeIndex === -1 ? input.length : closeIndex + 2;
      tokens.push({ type: 'comment', value: '', raw: input.slice(cursor, next) });
      cursor = next;
      continue;
    }
    if (isCssWhitespace(ch)) {
      let next = cursor + 1;
      while (next < input.length && isCssWhitespace(input[next])) next += 1;
      const raw = input.slice(cursor, next);
      tokens.push({ type: 'whitespace', value: raw, raw });
      cursor = next;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const parsed = consumeCssStringToken(input, cursor);
      tokens.push(parsed.token);
      cursor = parsed.next;
      continue;
    }
    if (ch === '<' && input.startsWith('<!--', cursor)) {
      tokens.push({ type: 'cdo', value: '<!--', raw: '<!--' });
      cursor += 4;
      continue;
    }
    if (ch === '-' && (input.startsWith('-->', cursor) || input.startsWith('--!>', cursor))) {
      const length = input[cursor + 2] === '!' ? 4 : 3;
      const raw = input.slice(cursor, cursor + length);
      tokens.push({ type: 'cdc', value: raw, raw });
      cursor += length;
      continue;
    }
    if (ch === '@' && wouldStartCssIdent(input, cursor + 1)) {
      const ident = consumeCssIdentSequence(input, cursor + 1);
      tokens.push({
        type: 'at-keyword',
        value: ident.value,
        raw: input.slice(cursor, ident.next),
      });
      cursor = ident.next;
      continue;
    }
    if (wouldStartCssIdent(input, cursor)) {
      const ident = consumeCssIdentSequence(input, cursor);
      if (input[ident.next] === '(') {
        const afterParen = ident.next + 1;
        if (ident.value.toLowerCase() === 'url') {
          let peek = afterParen;
          while (peek < input.length && isCssWhitespace(input[peek])) peek += 1;
          const nextChar = input[peek];
          if (nextChar !== '"' && nextChar !== "'") {
            const urlResult = consumeCssUrlToken(input, afterParen, cursor);
            tokens.push(urlResult.token);
            cursor = urlResult.next;
            continue;
          }
        }
        tokens.push({
          type: 'function',
          value: ident.value,
          raw: input.slice(cursor, afterParen),
        });
        cursor = afterParen;
        continue;
      }
      tokens.push({ type: 'ident', value: ident.value, raw: input.slice(cursor, ident.next) });
      cursor = ident.next;
      continue;
    }
    if (ch === '#') {
      let next = cursor + 1;
      while (next < input.length) {
        if (isValidCssEscape(input, next)) {
          next = consumeCssEscapedCodePoint(input, next).next;
        } else if (isIdentCode(input.codePointAt(next)!)) {
          next += input.codePointAt(next)! > 0xffff ? 2 : 1;
        } else {
          break;
        }
      }
      const raw = input.slice(cursor, next);
      tokens.push({ type: 'other', value: raw, raw });
      cursor = next;
      continue;
    }
    const singleType: CssTokenType =
      ch === '('
        ? 'paren-open'
        : ch === ')'
          ? 'paren-close'
          : ch === '{'
            ? 'brace-open'
            : ch === '}'
              ? 'brace-close'
              : ch === ';'
                ? 'semicolon'
                : ch === ','
                  ? 'comma'
                  : 'other';
    tokens.push({ type: singleType, value: ch, raw: ch });
    cursor += 1;
  }

  return tokens;
}

function escapeCssString(value: string): string {
  let escaped = '';
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (character === '\\' || character === '"') {
      escaped += `\\${character}`;
    } else if (character === '<') {
      escaped += '\\3c ';
    } else if (code <= 0x1f || code === 0x7f) {
      escaped += `\\${code.toString(16)} `;
    } else {
      escaped += character;
    }
  }
  return escaped;
}

function isCssTrivia(token: CssToken | undefined): boolean {
  return token?.type === 'whitespace' || token?.type === 'comment';
}

class CssComplexityLimitError extends Error {
  constructor() {
    super('CSS complexity limit exceeded.');
    this.name = 'CssComplexityLimitError';
  }
}

export interface CssSanitizeBudget {
  chars: number;
  steps: number;
  imports: number;
}

function createCssSanitizeBudget(): CssSanitizeBudget {
  return { chars: 0, steps: 0, imports: 0 };
}

function consumeCssInputBudget(rawInput: string, budget: CssSanitizeBudget): void {
  if (rawInput.length > MAX_CSS_INPUT_LENGTH) {
    throw new CssComplexityLimitError();
  }
  budget.chars += rawInput.length;
  if (budget.chars > MAX_CSS_INPUT_LENGTH) {
    throw new CssComplexityLimitError();
  }
}

function consumeCssWorkBudget(budget: CssSanitizeBudget, count = 1): void {
  budget.steps += count;
  if (budget.steps > MAX_CSS_TOKEN_BUDGET) {
    throw new CssComplexityLimitError();
  }
}

function consumeCssImportBudget(budget: CssSanitizeBudget, nextDepth: number): void {
  if (nextDepth > MAX_STYLESHEET_IMPORT_DEPTH) {
    throw new CssComplexityLimitError();
  }
  budget.imports += 1;
  if (budget.imports > MAX_STYLESHEET_IMPORT_COUNT) {
    throw new CssComplexityLimitError();
  }
}

function precomputeBalancedParens(
  tokens: readonly CssToken[],
  budget: CssSanitizeBudget,
): Int32Array {
  consumeCssWorkBudget(budget, tokens.length);
  const closeIndices = new Int32Array(tokens.length);
  closeIndices.fill(-1);
  const openStack: number[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.type === 'function' || token.type === 'paren-open') {
      if (openStack.length >= MAX_CSS_FUNCTION_DEPTH) {
        throw new CssComplexityLimitError();
      }
      openStack.push(index);
    } else if (token.type === 'paren-close' && openStack.length > 0) {
      const openIndex = openStack.pop()!;
      closeIndices[openIndex] = index;
    }
  }

  for (const unclosedIndex of openStack) {
    closeIndices[unclosedIndex] = tokens.length;
  }

  return closeIndices;
}

interface ParsedCssImport {
  target: string | null;
  mediaStart: number;
  mediaEnd: number;
  hasBlock: boolean;
  next: number;
}

function consumeCssImportStatement(
  tokens: readonly CssToken[],
  atIndex: number,
  endIndex: number,
  closeIndices: Int32Array,
): ParsedCssImport {
  const preludeStart = atIndex + 1;
  let preludeEnd = preludeStart;
  let cursor = preludeStart;
  let parenDepth = 0;
  let hasBlock = false;

  while (cursor < endIndex) {
    const current = tokens[cursor]!;
    if (parenDepth === 0) {
      if (current.type === 'semicolon') {
        preludeEnd = cursor;
        cursor += 1;
        break;
      }
      if (current.type === 'brace-close') {
        preludeEnd = cursor;
        break;
      }
      if (current.type === 'brace-open') {
        hasBlock = true;
        let braceDepth = 1;
        cursor += 1;
        while (cursor < endIndex && braceDepth > 0) {
          if (tokens[cursor]!.type === 'brace-open') braceDepth += 1;
          else if (tokens[cursor]!.type === 'brace-close') braceDepth -= 1;
          cursor += 1;
        }
        break;
      }
    }
    if (current.type === 'function' || current.type === 'paren-open') parenDepth += 1;
    else if (current.type === 'paren-close' && parenDepth > 0) parenDepth -= 1;
    cursor += 1;
    preludeEnd = cursor;
  }

  if (hasBlock) {
    return { target: null, mediaStart: 0, mediaEnd: 0, hasBlock: true, next: cursor };
  }

  let p = preludeStart;
  while (p < preludeEnd && isCssTrivia(tokens[p])) p += 1;
  const first = p < preludeEnd ? tokens[p] : undefined;
  let target: string;
  if (first?.type === 'string' || first?.type === 'url') {
    target = first.value;
    p += 1;
  } else if (first?.type === 'function' && first.value.toLowerCase() === 'url') {
    const closeIdx = closeIndices[p]!;
    const innerEnd = Math.min(closeIdx, preludeEnd);
    let significant: CssToken | undefined;
    let significantCount = 0;
    for (let k = p + 1; k < innerEnd; k += 1) {
      const entry = tokens[k]!;
      if (!isCssTrivia(entry)) {
        significant = entry;
        significantCount += 1;
      }
    }
    if (significantCount === 1 && significant?.type === 'string') {
      target = significant.value;
      p = closeIdx < preludeEnd ? closeIdx + 1 : preludeEnd;
    } else {
      return { target: null, mediaStart: 0, mediaEnd: 0, hasBlock: false, next: cursor };
    }
  } else {
    return { target: null, mediaStart: 0, mediaEnd: 0, hasBlock: false, next: cursor };
  }

  while (p < preludeEnd && isCssTrivia(tokens[p])) p += 1;
  for (let m = p; m < preludeEnd; m += 1) {
    const token = tokens[m]!;
    if (token.type === 'bad-string' || token.type === 'bad-url' || token.type === 'at-keyword') {
      return { target: null, mediaStart: 0, mediaEnd: 0, hasBlock: false, next: cursor };
    }
  }

  return { target, mediaStart: p, mediaEnd: preludeEnd, hasBlock: false, next: cursor };
}

type CssResourceResolver = (reference: string) => string | null;

function normalizeCssDataUri(trimmed: string): string {
  const comma = trimmed.indexOf(',');
  if (comma < 0) return trimmed;
  return `${trimmed.slice(0, comma + 1)}${trimmed.slice(comma + 1).replace(/[\t\r\n ]+/g, '')}`;
}

function defaultCssResourceResolver(
  reference: string,
  baseURI?: string | undefined,
): string | null {
  if (!isSafeEpubReference(reference, 'resource', baseURI)) return null;
  const trimmed = reference.trim();
  if (/^data:/i.test(trimmed)) return normalizeCssDataUri(trimmed);
  return decodedReference(trimmed);
}

function sanitizeImageSetTokenRange(
  fnName: string,
  tokens: readonly CssToken[],
  startIndex: number,
  endIndex: number,
  closeIndices: Int32Array,
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  functionDepth: number,
  importDepth: number,
  budget: CssSanitizeBudget,
): string {
  if (functionDepth > MAX_CSS_FUNCTION_DEPTH) {
    throw new CssComplexityLimitError();
  }
  const groupRanges: Array<[number, number]> = [];
  let groupStart = startIndex;
  let depth = 0;
  for (let idx = startIndex; idx < endIndex; idx += 1) {
    const token = tokens[idx]!;
    if (depth === 0 && token.type === 'comma') {
      groupRanges.push([groupStart, idx]);
      groupStart = idx + 1;
      continue;
    }
    if (token.type === 'function' || token.type === 'paren-open') depth += 1;
    else if (token.type === 'paren-close' && depth > 0) depth -= 1;
  }
  groupRanges.push([groupStart, endIndex]);

  const safeCandidates: string[] = [];
  for (const [rangeStart, rangeEnd] of groupRanges) {
    let idx = rangeStart;
    while (idx < rangeEnd && isCssTrivia(tokens[idx])) idx += 1;
    const head = idx < rangeEnd ? tokens[idx] : undefined;
    if (!head) continue;
    if (head.type === 'string') {
      const resolved = resolveResource(head.value);
      if (!resolved) continue;
      const rest = sanitizeCssTokenRange(
        tokens,
        idx + 1,
        rangeEnd,
        closeIndices,
        baseURI,
        resolveResource,
        functionDepth,
        importDepth,
        budget,
      ).trim();
      const normalizedUrl = `url("${escapeCssString(resolved)}")`;
      safeCandidates.push(rest ? `${normalizedUrl} ${rest}` : normalizedUrl);
      continue;
    }
    const sanitizedGroup = sanitizeCssTokenRange(
      tokens,
      idx,
      rangeEnd,
      closeIndices,
      baseURI,
      resolveResource,
      functionDepth,
      importDepth,
      budget,
    ).trim();
    if (!sanitizedGroup || /^none(?:\s|$)/i.test(sanitizedGroup)) continue;
    safeCandidates.push(sanitizedGroup);
  }

  return safeCandidates.length > 0 ? `${fnName}(${safeCandidates.join(', ')})` : 'none';
}

function sanitizeCssTokenRange(
  tokens: readonly CssToken[],
  startIndex: number,
  endIndex: number,
  closeIndices: Int32Array,
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  functionDepth: number,
  importDepth: number,
  budget: CssSanitizeBudget,
): string {
  if (functionDepth > MAX_CSS_FUNCTION_DEPTH) {
    throw new CssComplexityLimitError();
  }
  let output = '';
  let index = startIndex;

  while (index < endIndex) {
    consumeCssWorkBudget(budget);
    const token = tokens[index]!;
    if (token.type === 'comment' || token.type === 'cdo' || token.type === 'cdc') {
      output += ' ';
      index += 1;
      continue;
    }
    if (token.type === 'bad-url') {
      output += 'none';
      index += 1;
      continue;
    }
    if (token.type === 'bad-string') {
      output += '""';
      index += 1;
      continue;
    }
    if (token.type === 'string') {
      output += `"${escapeCssString(token.value)}"`;
      index += 1;
      continue;
    }
    if (token.type === 'url') {
      const resolved = resolveResource(token.value);
      output += resolved ? `url("${escapeCssString(resolved)}")` : 'none';
      index += 1;
      continue;
    }
    if (token.type === 'at-keyword' && token.value.toLowerCase() === 'import') {
      const parsed = consumeCssImportStatement(tokens, index, endIndex, closeIndices);
      index = parsed.next;
      const rawTarget = parsed.target;
      const trimmedTarget = rawTarget?.trim() ?? '';
      if (
        trimmedTarget &&
        SAFE_DATA_STYLESHEET.test(trimmedTarget) &&
        trimmedTarget.length > MAX_CSS_DATA_URI_LENGTH
      ) {
        throw new CssComplexityLimitError();
      }
      if (rawTarget !== null && isSafeEpubReference(rawTarget, 'stylesheet', baseURI)) {
        const nextImportDepth = importDepth + 1;
        consumeCssImportBudget(budget, nextImportDepth);
        const media =
          parsed.mediaStart < parsed.mediaEnd
            ? sanitizeCssTokenRange(
                tokens,
                parsed.mediaStart,
                parsed.mediaEnd,
                closeIndices,
                baseURI,
                resolveResource,
                functionDepth,
                nextImportDepth,
                budget,
              ).trim()
            : '';
        if (/^data:/i.test(trimmedTarget)) {
          const embedded = decodeDataStylesheet(rawTarget);
          const sanitizedEmbedded =
            embedded !== null
              ? sanitizePlainOrTokenizedCss(
                  embedded,
                  baseURI,
                  resolveResource,
                  false,
                  budget,
                  nextImportDepth,
                ).trim()
              : '';
          if (sanitizedEmbedded) {
            output += media ? `@media ${media} {\n${sanitizedEmbedded}\n}` : sanitizedEmbedded;
          }
        } else {
          const safeImport = decodedReference(rawTarget);
          if (safeImport) {
            output += `@import "${escapeCssString(safeImport)}"${media ? ` ${media}` : ''};`;
          }
        }
      }
      continue;
    }
    if (token.type === 'function') {
      const fnName = token.value.toLowerCase();
      const closeIdx = closeIndices[index]!;
      const innerStart = index + 1;
      const innerEnd = Math.min(closeIdx, endIndex);
      index = closeIdx < endIndex ? closeIdx + 1 : endIndex;
      if (fnName === 'url' || fnName === 'src') {
        let significant: CssToken | undefined;
        let significantCount = 0;
        for (let k = innerStart; k < innerEnd; k += 1) {
          const entry = tokens[k]!;
          if (!isCssTrivia(entry)) {
            significant = entry;
            significantCount += 1;
          }
        }
        if (significantCount === 1 && significant?.type === 'string') {
          const resolved = resolveResource(significant.value);
          output += resolved ? `url("${escapeCssString(resolved)}")` : 'none';
        } else {
          output += 'none';
        }
        continue;
      }
      if (fnName === 'image-set' || fnName === '-webkit-image-set') {
        output += sanitizeImageSetTokenRange(
          fnName,
          tokens,
          innerStart,
          innerEnd,
          closeIndices,
          baseURI,
          resolveResource,
          functionDepth + 1,
          importDepth,
          budget,
        );
        continue;
      }
      if (fnName === 'expression') {
        output += 'none';
        continue;
      }
      const sanitizedInner = sanitizeCssTokenRange(
        tokens,
        innerStart,
        innerEnd,
        closeIndices,
        baseURI,
        resolveResource,
        functionDepth + 1,
        importDepth,
        budget,
      );
      output += `${token.raw}${sanitizedInner})`;
      continue;
    }
    if (
      token.type === 'other' &&
      token.value === '<' &&
      (index + 1 >= endIndex || tokens[index + 1]?.value === '/')
    ) {
      output += '< ';
      index += 1;
      continue;
    }
    if (
      token.type === 'ident' &&
      (AUTHOR_COLOR_PROPERTIES.has(token.value.toLowerCase()) ||
        token.value.toLowerCase() === 'important')
    ) {
      output += token.value;
      index += 1;
      continue;
    }
    output += token.raw;
    index += 1;
  }

  return output;
}

function sanitizeCssTokens(
  tokens: readonly CssToken[],
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  importDepth = 0,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
): string {
  const closeIndices = precomputeBalancedParens(tokens, budget);
  return sanitizeCssTokenRange(
    tokens,
    0,
    tokens.length,
    closeIndices,
    baseURI,
    resolveResource,
    0,
    importDepth,
    budget,
  );
}

function skipCssComment(input: string, start: number): number {
  const end = input.indexOf('*/', start + 2);
  return end === -1 ? input.length : end + 2;
}

function skipCssQuoted(input: string, start: number): number {
  const quote = input[start];
  let index = start + 1;
  while (index < input.length) {
    const ch = input[index];
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === quote) return index + 1;
    index += 1;
  }
  return input.length;
}

function skipCssWhitespaceAndComments(input: string, start: number): number {
  let index = start;
  while (index < input.length) {
    const ch = input[index]!;
    if (/\s/.test(ch)) {
      index += 1;
      continue;
    }
    if (ch === '/' && input[index + 1] === '*') {
      index = skipCssComment(input, index);
      continue;
    }
    break;
  }
  return index;
}

function scanCssSegmentEnd(input: string, start: number): number {
  let index = start;
  let parenDepth = 0;
  while (index < input.length) {
    const ch = input[index]!;
    if (ch === '\\' && index + 1 < input.length) {
      index += 2;
      continue;
    }
    if (ch === '/' && input[index + 1] === '*') {
      index = skipCssComment(input, index);
      continue;
    }
    if (ch === "'" || ch === '"') {
      index = skipCssQuoted(input, index);
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      index += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      index += 1;
      continue;
    }
    if (parenDepth === 0 && (ch === ';' || ch === '{' || ch === '}')) {
      return index;
    }
    index += 1;
  }
  return input.length;
}

function stripTrailingImportant(value: string, budget: CssSanitizeBudget): string {
  type ValueSpan = {
    kind: 'ws' | 'comment' | 'bang' | 'ident' | 'other';
    value?: string | undefined;
    start: number;
    end: number;
  };
  const spans: ValueSpan[] = [];
  let index = 0;
  while (index < value.length) {
    consumeCssWorkBudget(budget);
    const ch = value[index]!;
    if (/\s/.test(ch)) {
      const start = index;
      while (index < value.length && /\s/.test(value[index]!)) index += 1;
      spans.push({ kind: 'ws', start, end: index });
      continue;
    }
    if (ch === '/' && value[index + 1] === '*') {
      const end = skipCssComment(value, index);
      spans.push({ kind: 'comment', start: index, end });
      index = end;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = skipCssQuoted(value, index);
      spans.push({ kind: 'other', start: index, end });
      index = end;
      continue;
    }
    if (ch === '!') {
      spans.push({ kind: 'bang', start: index, end: index + 1 });
      index += 1;
      continue;
    }
    if (wouldStartCssIdent(value, index)) {
      const ident = consumeCssIdentSequence(value, index);
      spans.push({ kind: 'ident', value: ident.value, start: index, end: ident.next });
      index = ident.next;
      continue;
    }
    spans.push({ kind: 'other', start: index, end: index + 1 });
    index += 1;
  }

  let endIdx = spans.length - 1;
  while (endIdx >= 0 && (spans[endIdx]!.kind === 'ws' || spans[endIdx]!.kind === 'comment')) {
    endIdx -= 1;
  }
  const identSpan = endIdx >= 0 ? spans[endIdx] : undefined;
  if (
    !identSpan ||
    identSpan.kind !== 'ident' ||
    (identSpan.value ?? value.slice(identSpan.start, identSpan.end)).toLowerCase() !== 'important'
  ) {
    return value;
  }
  endIdx -= 1;
  while (endIdx >= 0 && (spans[endIdx]!.kind === 'ws' || spans[endIdx]!.kind === 'comment')) {
    endIdx -= 1;
  }
  const bangSpan = endIdx >= 0 ? spans[endIdx] : undefined;
  if (!bangSpan || bangSpan.kind !== 'bang') {
    return value;
  }

  let cut = bangSpan.start;
  while (cut > 0 && /\s/.test(value[cut - 1]!)) {
    cut -= 1;
  }
  return value.slice(0, cut);
}

function stripImportantColorDeclarations(
  css: string,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
): string {
  if (!css.includes('!')) {
    if (css.length > 0) {
      consumeCssWorkBudget(budget, Math.max(1, Math.ceil(css.length / 64)));
    }
    return css;
  }
  const out: string[] = [];
  let index = 0;
  let atDeclarationStart = true;

  while (index < css.length) {
    consumeCssWorkBudget(budget);
    if (atDeclarationStart) {
      const propStart = skipCssWhitespaceAndComments(css, index);
      const propIdent = wouldStartCssIdent(css, propStart)
        ? consumeCssIdentSequence(css, propStart)
        : null;
      if (propIdent && propIdent.next > propStart) {
        const colonIdx = skipCssWhitespaceAndComments(css, propIdent.next);
        if (css[colonIdx] === ':' && css[colonIdx + 1] !== ':') {
          const delimIdx = scanCssSegmentEnd(css, colonIdx + 1);
          if (css[delimIdx] === '{') {
            out.push(css.slice(index, delimIdx + 1));
            index = delimIdx + 1;
            atDeclarationStart = true;
            continue;
          }
          const propName = propIdent.value.toLowerCase();
          const rawValue = css.slice(colonIdx + 1, delimIdx);
          const cleanedValue = AUTHOR_COLOR_PROPERTIES.has(propName)
            ? stripTrailingImportant(rawValue, budget)
            : rawValue;
          out.push(css.slice(index, colonIdx + 1), cleanedValue);
          if (delimIdx < css.length) {
            out.push(css[delimIdx]!);
            index = delimIdx + 1;
          } else {
            index = delimIdx;
          }
          atDeclarationStart = true;
          continue;
        }
      }
    }

    const delimIdx = scanCssSegmentEnd(css, index);
    if (delimIdx < css.length) {
      out.push(css.slice(index, delimIdx + 1));
      index = delimIdx + 1;
      atDeclarationStart = true;
    } else {
      out.push(css.slice(index));
      index = css.length;
    }
  }

  return out.join('');
}

const EPUB_WRITING_MODE_DECLARATION =
  /(^|[;{]\s*)-epub-writing-mode\s*:\s*(vertical-(?:rl|lr)|horizontal-tb)(\s*!important)?(?=\s*(?:;|}|$))(?!\s*;\s*writing-mode\s*:)/gi;

function normalizeEpubWritingModeCss(css: string): string {
  if (!css.toLowerCase().includes('-epub-writing-mode')) return css;
  return css.replace(
    EPUB_WRITING_MODE_DECLARATION,
    (_whole, prefix: string, mode: string, important?: string) => {
      const priority = important ? ' !important' : '';
      return `${prefix}-epub-writing-mode: ${mode}${priority}; writing-mode: ${mode}${priority}`;
    },
  );
}

const WRITING_MODE_DECLARATION =
  /(?:^|;)\s*(?:-(?:webkit|epub)-)?writing-mode\s*:\s*([a-z-]+)\s*(?:!important)?\s*(?=;|$)/gi;

function isVerticalWritingMode(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (
    normalized.startsWith('vertical') ||
    normalized === '-webkit-vertical-rl' ||
    normalized === '-epub-vertical-rl' ||
    normalized === '-webkit-vertical-lr' ||
    normalized === '-epub-vertical-lr' ||
    normalized === 'tb-rl' ||
    normalized === 'tb-lr'
  );
}

function isVerticalRlWritingMode(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (
    normalized === 'vertical-rl' ||
    normalized === '-webkit-vertical-rl' ||
    normalized === '-epub-vertical-rl' ||
    normalized === 'tb-rl'
  );
}

function readExplicitDocumentDirection(
  doc: Document | null | undefined,
): ReaderReadingDirection | null {
  const explicitDirs = [
    doc?.documentElement?.getAttribute?.('dir'),
    doc?.body?.getAttribute?.('dir'),
    doc?.dir,
  ];
  for (const candidate of explicitDirs) {
    const normalized = typeof candidate === 'string' ? candidate.trim().toLowerCase() : '';
    if (normalized === 'rtl') return 'rtl';
    if (normalized === 'ltr') return 'ltr';
  }
  return null;
}

function extractInlineWritingMode(styleText: string | null): string {
  if (!styleText) return '';
  let resolved = '';
  for (const match of styleText.matchAll(WRITING_MODE_DECLARATION)) {
    if (match[1]) resolved = match[1].trim().toLowerCase();
  }
  return resolved;
}

const documentWritingModeCache = new WeakMap<Document, { signature: string; mode: string }>();

function isEnabledAuthorStyleElement(styleEl: Element): boolean {
  if (isInternalReaderStyleElement(styleEl)) return false;
  if ((styleEl as HTMLStyleElement).disabled) return false;
  return (styleEl.getAttribute('media') ?? '').trim().toLowerCase() !== 'not all';
}

function hasAuthorWritingModeStylesheet(document: Document | null | undefined): boolean {
  if (!document) return false;
  const styles = document.getElementsByTagName('style');
  for (let i = 0; i < styles.length; i += 1) {
    const styleEl = styles[i]!;
    if (!isEnabledAuthorStyleElement(styleEl)) continue;
    if ((styleEl.textContent ?? '').toLowerCase().includes('writing-mode')) {
      return true;
    }
  }
  const links = document.getElementsByTagName('link');
  for (let i = 0; i < links.length; i += 1) {
    const linkEl = links[i]!;
    if (!isStylesheetLink(linkEl) || linkEl.disabled) continue;
    if ((linkEl.getAttribute('media') ?? '').trim().toLowerCase() !== 'not all') {
      return true;
    }
  }
  return false;
}

function computeDocumentWritingModeSignature(document: Document): string {
  const rootMode = extractInlineWritingMode(document.documentElement?.getAttribute('style'));
  const bodyMode = extractInlineWritingMode(document.body?.getAttribute('style'));
  const hasView = document.defaultView ? '1' : '0';
  const styles = document.getElementsByTagName('style');
  let stylePart = '';
  for (let i = 0; i < styles.length; i += 1) {
    const styleEl = styles[i]!;
    if (!isEnabledAuthorStyleElement(styleEl)) continue;
    const cssText = styleEl.textContent ?? '';
    if (!cssText.toLowerCase().includes('writing-mode')) continue;
    stylePart += `|s:${i}:${styleEl.getAttribute('media') ?? ''}:${cssText.length}`;
  }
  const links = document.getElementsByTagName('link');
  for (let i = 0; i < links.length; i += 1) {
    const linkEl = links[i]!;
    if (!isStylesheetLink(linkEl) || linkEl.disabled) continue;
    const media = linkEl.getAttribute('media') ?? '';
    if (media.trim().toLowerCase() === 'not all') continue;
    stylePart += `|l:${linkEl.getAttribute('href') ?? ''}:${media}`;
  }
  return `${hasView}|${rootMode}|${bodyMode}${stylePart}`;
}

function extractStylesheetWritingMode(document: Document, element: Element): string {
  let resolved = '';
  const styles = document.getElementsByTagName('style');
  for (let i = 0; i < styles.length; i += 1) {
    const styleEl = styles[i]!;
    if (!isEnabledAuthorStyleElement(styleEl)) continue;
    const cssText = styleEl.textContent ?? '';
    if (!cssText.toLowerCase().includes('writing-mode')) continue;
    for (const blockMatch of cssText.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const rawSelector = blockMatch[1]?.trim();
      const declarations = blockMatch[2] ?? '';
      if (!rawSelector || !declarations.toLowerCase().includes('writing-mode')) continue;
      const mode = extractInlineWritingMode(declarations);
      if (!mode) continue;
      for (const selectorPart of rawSelector.split(',')) {
        const selector = selectorPart.trim();
        if (!selector) continue;
        try {
          if (element.matches(selector)) resolved = mode;
        } catch {
          if (selector.toLowerCase() === element.localName?.toLowerCase()) {
            resolved = mode;
          }
        }
      }
    }
  }
  return resolved;
}

function readElementWritingMode(element: Element | null | undefined): string {
  if (!element) return '';
  const doc = element.ownerDocument;
  const checkStylesheets = hasAuthorWritingModeStylesheet(doc);
  const view = checkStylesheets ? doc?.defaultView : null;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      const computed = view.getComputedStyle(element);
      const computedMode = (
        computed.getPropertyValue('writing-mode') ||
        computed.getPropertyValue('-webkit-writing-mode') ||
        (computed as CSSStyleDeclaration & { writingMode?: string }).writingMode ||
        ''
      )
        .trim()
        .toLowerCase();
      if (computedMode) return computedMode;
    } catch {
      // Fall back to inline and stylesheet inspection when computed styles are unavailable.
    }
  }
  const inlineStyle =
    (element as HTMLElement).style?.getPropertyValue?.('writing-mode') ||
    (element as HTMLElement).style?.getPropertyValue?.('-webkit-writing-mode') ||
    (element as HTMLElement).style?.getPropertyValue?.('-epub-writing-mode') ||
    extractInlineWritingMode(element.getAttribute('style'));
  const normalizedInline = inlineStyle.trim().toLowerCase();
  if (normalizedInline) return normalizedInline;
  return checkStylesheets && doc ? extractStylesheetWritingMode(doc, element) : '';
}

function setElementWritingMode(element: Element, mode: string): void {
  const htmlElement = element as HTMLElement;
  if (htmlElement.style && typeof htmlElement.style.setProperty === 'function') {
    htmlElement.style.setProperty('writing-mode', mode);
    return;
  }
  const existing = element.getAttribute('style')?.trim() ?? '';
  const prefix =
    existing && !existing.endsWith(';') ? `${existing}; ` : existing ? `${existing} ` : '';
  element.setAttribute('style', `${prefix}writing-mode: ${mode};`);
}

export function syncDocumentWritingMode(document: Document | null | undefined): string {
  if (!document?.documentElement) return '';
  const initialSignature = computeDocumentWritingModeSignature(document);
  const cached = documentWritingModeCache.get(document);
  if (cached?.signature === initialSignature) {
    return cached.mode;
  }
  const rootMode = readElementWritingMode(document.documentElement);
  if (isVerticalWritingMode(rootMode)) {
    documentWritingModeCache.set(document, { signature: initialSignature, mode: rootMode });
    return rootMode;
  }
  const bodyMode = readElementWritingMode(document.body);
  if (isVerticalWritingMode(bodyMode)) {
    setElementWritingMode(document.documentElement, bodyMode);
    documentWritingModeCache.set(document, {
      signature: computeDocumentWritingModeSignature(document),
      mode: bodyMode,
    });
    return bodyMode;
  }
  const resolved = rootMode || bodyMode;
  documentWritingModeCache.set(document, { signature: initialSignature, mode: resolved });
  return resolved;
}

async function sanitizeCssWithImports(
  rawCss: string,
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  resolveImport: (
    safeTarget: string,
    nextDepth: number,
    budget: CssSanitizeBudget,
  ) => Promise<string | null>,
  isAborted?: (() => boolean) | undefined,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
  importDepth = 0,
): Promise<string | null> {
  if (isAborted?.()) {
    throw createAbortedSpineSanitizeError();
  }
  if (importDepth > MAX_STYLESHEET_IMPORT_DEPTH || rawCss.length > MAX_CSS_INPUT_LENGTH) {
    throw new CssComplexityLimitError();
  }
  if (!CSS_REQUIRES_TOKENIZATION.test(rawCss)) {
    consumeCssInputBudget(rawCss, budget);
    return normalizeEpubWritingModeCss(stripImportantColorDeclarations(rawCss, budget));
  }
  const tokens = tokenizeCss(rawCss, budget);
  const closeIndices = precomputeBalancedParens(tokens, budget);
  if (
    !tokens.some((token) => token.type === 'at-keyword' && token.value.toLowerCase() === 'import')
  ) {
    return normalizeEpubWritingModeCss(
      stripImportantColorDeclarations(
        sanitizeCssTokenRange(
          tokens,
          0,
          tokens.length,
          closeIndices,
          baseURI,
          resolveResource,
          0,
          importDepth,
          budget,
        ),
        budget,
      ),
    );
  }
  let output = '';
  let chunkStart = 0;
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.type === 'at-keyword' && token.value.toLowerCase() === 'import') {
      if (index > chunkStart) {
        output += sanitizeCssTokenRange(
          tokens,
          chunkStart,
          index,
          closeIndices,
          baseURI,
          resolveResource,
          0,
          importDepth,
          budget,
        );
      }
      const parsed = consumeCssImportStatement(tokens, index, tokens.length, closeIndices);
      index = parsed.next;
      chunkStart = index;
      const rawTarget = parsed.target;
      const trimmedTarget = rawTarget?.trim() ?? '';
      if (
        trimmedTarget &&
        SAFE_DATA_STYLESHEET.test(trimmedTarget) &&
        trimmedTarget.length > MAX_CSS_DATA_URI_LENGTH
      ) {
        throw new CssComplexityLimitError();
      }
      if (isAborted?.()) {
        throw createAbortedSpineSanitizeError();
      }
      if (rawTarget !== null && isSafeEpubReference(rawTarget, 'stylesheet', baseURI)) {
        const nextImportDepth = importDepth + 1;
        consumeCssImportBudget(budget, nextImportDepth);
        let importedCss: string | null = null;
        if (/^data:/i.test(trimmedTarget)) {
          const embedded = decodeDataStylesheet(rawTarget);
          if (embedded !== null) {
            importedCss = await sanitizeCssWithImports(
              embedded,
              baseURI,
              resolveResource,
              resolveImport,
              isAborted,
              budget,
              nextImportDepth,
            );
          }
        } else {
          const safeTarget = decodedReference(rawTarget);
          if (safeTarget !== null && !/^data:/i.test(safeTarget)) {
            importedCss = await resolveImport(safeTarget, nextImportDepth, budget);
          }
        }
        if (isAborted?.()) {
          throw createAbortedSpineSanitizeError();
        }
        if (importedCss) {
          const media =
            parsed.mediaStart < parsed.mediaEnd
              ? sanitizeCssTokenRange(
                  tokens,
                  parsed.mediaStart,
                  parsed.mediaEnd,
                  closeIndices,
                  baseURI,
                  resolveResource,
                  0,
                  nextImportDepth,
                  budget,
                ).trim()
              : '';
          output += media ? `@media ${media} {\n${importedCss}\n}` : importedCss;
        }
      }
      continue;
    }
    index += 1;
  }
  if (chunkStart < tokens.length) {
    output += sanitizeCssTokenRange(
      tokens,
      chunkStart,
      tokens.length,
      closeIndices,
      baseURI,
      resolveResource,
      0,
      importDepth,
      budget,
    );
  }
  return normalizeEpubWritingModeCss(stripImportantColorDeclarations(output, budget));
}

function sanitizePlainOrTokenizedCss(
  value: string,
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  stripImportantColors = true,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
  importDepth = 0,
): string {
  if (importDepth > MAX_STYLESHEET_IMPORT_DEPTH || value.length > MAX_CSS_INPUT_LENGTH) {
    throw new CssComplexityLimitError();
  }
  if (!CSS_REQUIRES_TOKENIZATION.test(value)) {
    consumeCssInputBudget(value, budget);
    if (!stripImportantColors) {
      if (value.length > 0) {
        consumeCssWorkBudget(budget, Math.max(1, Math.ceil(value.length / 64)));
      }
      return normalizeEpubWritingModeCss(value);
    }
    return normalizeEpubWritingModeCss(stripImportantColorDeclarations(value, budget));
  }
  const sanitized = sanitizeCssTokens(
    tokenizeCss(value, budget),
    baseURI,
    resolveResource,
    importDepth,
    budget,
  );
  return normalizeEpubWritingModeCss(
    stripImportantColors ? stripImportantColorDeclarations(sanitized, budget) : sanitized,
  );
}

export function sanitizeCss(
  value: string,
  baseURI?: string | undefined,
  resolveResource?: CssResourceResolver | undefined,
): string {
  try {
    return sanitizePlainOrTokenizedCss(
      value,
      baseURI,
      resolveResource ?? ((reference) => defaultCssResourceResolver(reference, baseURI)),
    );
  } catch (error) {
    if (error instanceof CssComplexityLimitError) return '';
    throw error;
  }
}

function isLocalUrlObject(url: URL, referenceBaseURI?: string): boolean {
  if (url.protocol === 'blob:') return isSameOriginBlobUrl(url.href, referenceBaseURI);
  if (['file:', 'capacitor:', 'ionic:'].includes(url.protocol)) return true;
  if (!['http:', 'https:'].includes(url.protocol)) return false;
  if (
    typeof window !== 'undefined' &&
    window.location.origin !== 'null' &&
    url.origin === window.location.origin
  ) {
    return true;
  }
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function resolveDocumentBaseUri(document: Document, fallbackWindow?: Window | null): string {
  const baseUri = document.baseURI;
  if (baseUri && baseUri !== 'about:blank') return baseUri;
  const winHref = fallbackWindow?.location?.href;
  if (winHref && winHref !== 'about:blank') return winHref;
  return typeof window !== 'undefined' ? window.location.href : 'http://localhost/';
}

function isLocalContentUrl(
  value: string,
  document: Document,
  fallbackWindow?: Window | null,
): boolean {
  try {
    const baseURI = resolveDocumentBaseUri(document, fallbackWindow);
    return isLocalUrlObject(new URL(value, baseURI), baseURI);
  } catch {
    return false;
  }
}

const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
const BCP47_SUBTAG_PATTERN = /^[A-Za-z0-9]{1,8}$/;
const BCP47_PRIMARY_LANGUAGE_PATTERN = /^[A-Za-z]{2,3}$/;
const BCP47_EXTLANG_PATTERN = /^[A-Za-z]{3}$/;
const BCP47_SCRIPT_PATTERN = /^[A-Za-z]{4}$/;
const BCP47_REGION_PATTERN = /^(?:[A-Za-z]{2}|\d{3})$/;
const BCP47_VARIANT_PATTERN = /^(?:[A-Za-z0-9]{5,8}|\d[A-Za-z0-9]{3})$/;
const BCP47_SINGLETON_PATTERN = /^[0-9A-WY-Za-wy-z]$/;
const BCP47_EXTENSION_SUBTAG_PATTERN = /^[A-Za-z0-9]{2,8}$/;
const INLINE_DIRECTION_DECLARATION =
  /(?:^|;)\s*direction\s*:\s*(ltr|rtl)\s*(?:!important)?\s*(?=;|$)/gi;

export function normalizeEpubLanguageTag(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replaceAll('_', '-');
  if (!cleaned) return null;
  const subtags = cleaned.split('-');
  if (subtags.some((part) => !BCP47_SUBTAG_PATTERN.test(part))) return null;

  const primaryRaw = subtags[0];
  if (!primaryRaw || !BCP47_PRIMARY_LANGUAGE_PATTERN.test(primaryRaw)) return null;
  const primary = primaryRaw.toLowerCase();
  if (primary === 'und') return null;

  const normalized: string[] = [primary];
  let index = 1;

  let extlangCount = 0;
  while (
    index < subtags.length &&
    extlangCount < 3 &&
    BCP47_EXTLANG_PATTERN.test(subtags[index]!)
  ) {
    normalized.push(subtags[index]!.toLowerCase());
    index += 1;
    extlangCount += 1;
  }

  if (index < subtags.length && BCP47_SCRIPT_PATTERN.test(subtags[index]!)) {
    const script = subtags[index]!;
    normalized.push(`${script.slice(0, 1).toUpperCase()}${script.slice(1).toLowerCase()}`);
    index += 1;
  }

  if (index < subtags.length && BCP47_REGION_PATTERN.test(subtags[index]!)) {
    const region = subtags[index]!;
    normalized.push(region.length === 2 ? region.toUpperCase() : region);
    index += 1;
  }

  const seenVariants = new Set<string>();
  while (index < subtags.length && BCP47_VARIANT_PATTERN.test(subtags[index]!)) {
    const variant = subtags[index]!.toLowerCase();
    if (seenVariants.has(variant)) return null;
    seenVariants.add(variant);
    normalized.push(variant);
    index += 1;
  }

  const seenSingletons = new Set<string>();
  while (index < subtags.length && BCP47_SINGLETON_PATTERN.test(subtags[index]!)) {
    const singleton = subtags[index]!.toLowerCase();
    if (seenSingletons.has(singleton)) return null;
    seenSingletons.add(singleton);
    normalized.push(singleton);
    index += 1;
    let extensionSubtagCount = 0;
    while (index < subtags.length && BCP47_EXTENSION_SUBTAG_PATTERN.test(subtags[index]!)) {
      normalized.push(subtags[index]!.toLowerCase());
      index += 1;
      extensionSubtagCount += 1;
    }
    if (extensionSubtagCount === 0) return null;
  }

  if (index < subtags.length && subtags[index]!.toLowerCase() === 'x') {
    normalized.push('x');
    index += 1;
    let privateSubtagCount = 0;
    while (index < subtags.length && BCP47_SUBTAG_PATTERN.test(subtags[index]!)) {
      normalized.push(subtags[index]!.toLowerCase());
      index += 1;
      privateSubtagCount += 1;
    }
    if (privateSubtagCount === 0) return null;
  }

  return index === subtags.length ? normalized.join('-') : null;
}

function extractNormalizedPrimaryLanguage(raw: unknown): string | null {
  if (typeof raw === 'string') {
    return normalizeEpubLanguageTag(raw);
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const normalized = normalizeEpubLanguageTag(entry);
      if (normalized) return normalized;
    }
  }
  return null;
}

function resolveBookPrimaryLanguage(book: EpubBookLike | null | undefined): string | null {
  if (!book || typeof book !== 'object') return null;
  return (
    extractNormalizedPrimaryLanguage(book.packaging?.metadata?.language) ??
    extractNormalizedPrimaryLanguage(book.package?.metadata?.language)
  );
}

function isXmlLangAttribute(attribute: Attr): boolean {
  const lowerName = attribute.name.toLowerCase();
  if (lowerName === 'xml:lang') return true;
  return attribute.namespaceURI === XML_NAMESPACE && attribute.localName.toLowerCase() === 'lang';
}

function isHtmlLangAttribute(attribute: Attr): boolean {
  if (isXmlLangAttribute(attribute)) return false;
  return (
    attribute.name.toLowerCase() === 'lang' &&
    (attribute.namespaceURI === null || attribute.namespaceURI === XHTML_NAMESPACE)
  );
}

function readDirectElementLanguage(element: Element): string | null {
  let rawHtmlLang: string | null = null;
  let rawXmlLang: string | null = null;
  for (const attribute of element.attributes) {
    if (isHtmlLangAttribute(attribute) && rawHtmlLang === null) {
      rawHtmlLang = attribute.value;
    } else if (isXmlLangAttribute(attribute) && rawXmlLang === null) {
      rawXmlLang = attribute.value;
    }
  }
  return normalizeEpubLanguageTag(rawHtmlLang) ?? normalizeEpubLanguageTag(rawXmlLang);
}

function normalizeElementLanguageAttributes(element: Element): string | null {
  const htmlLangAttrs: Attr[] = [];
  let rawHtmlLang: string | null = null;
  let rawXmlLang: string | null = null;

  for (const attribute of [...element.attributes]) {
    if (isHtmlLangAttribute(attribute)) {
      htmlLangAttrs.push(attribute);
      if (rawHtmlLang === null) {
        rawHtmlLang = attribute.value;
      }
    } else if (isXmlLangAttribute(attribute) && rawXmlLang === null) {
      rawXmlLang = attribute.value;
    }
  }

  if (htmlLangAttrs.length === 0 && rawXmlLang === null) {
    return null;
  }

  const normalizedHtmlLang = normalizeEpubLanguageTag(rawHtmlLang);
  const normalizedXmlLang = normalizeEpubLanguageTag(rawXmlLang);
  const resolved = normalizedHtmlLang ?? normalizedXmlLang;

  for (const attribute of htmlLangAttrs) {
    if (!resolved || attribute.name !== 'lang' || attribute.namespaceURI !== null) {
      element.removeAttributeNode(attribute);
    }
  }

  if (resolved) {
    if (element.getAttribute('lang') !== resolved) {
      element.setAttribute('lang', resolved);
    }
    return resolved;
  }

  return null;
}

function applyFallbackDocumentLanguage(
  document: Document | null | undefined,
  fallbackLanguage?: string | null | undefined,
): void {
  const root = document?.documentElement;
  if (!root) return;
  if (readDirectElementLanguage(root)) return;
  const normalizedFallback = normalizeEpubLanguageTag(fallbackLanguage);
  if (normalizedFallback) {
    root.setAttribute('lang', normalizedFallback);
  }
}

function normalizeTextDirection(raw: unknown, allowAuto = true): ReaderTextDirection | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'ltr' || cleaned === 'rtl') return cleaned;
  if (allowAuto && cleaned === 'auto') return 'auto';
  return null;
}

function extractInlineDirection(styleText: string | null): 'ltr' | 'rtl' | null {
  if (!styleText) return null;
  let resolved: 'ltr' | 'rtl' | null = null;
  for (const match of styleText.matchAll(INLINE_DIRECTION_DECLARATION)) {
    const value = match[1]?.trim().toLowerCase();
    if (value === 'ltr' || value === 'rtl') {
      resolved = value;
    }
  }
  return resolved;
}

function unwrapSingleTextWrapper(
  container: Element | null,
  expectedNormalizedText: string,
): Element | null {
  if (!container || !expectedNormalizedText) return container;
  let current: Element = container;
  while (current.children.length === 1) {
    const child = current.firstElementChild;
    if (!child) break;
    if (normalizePassageText(child.textContent ?? '') !== expectedNormalizedText) {
      break;
    }
    current = child;
  }
  return current;
}

function resolveAncestorLanguage(
  source: Element | null,
  fallbackLanguage?: string | null | undefined,
): string | undefined {
  for (let current = source; current; current = current.parentElement) {
    const direct = readDirectElementLanguage(current);
    if (direct) return direct;
  }
  return normalizeEpubLanguageTag(fallbackLanguage) ?? undefined;
}

function resolveAncestorDirection(source: Element | null): ReaderTextDirection | undefined {
  for (let current = source; current; current = current.parentElement) {
    const attrDir = normalizeTextDirection(getAttributeCaseInsensitive(current, 'dir'), true);
    if (attrDir) return attrDir;
    const inlineDir = extractInlineDirection(getAttributeCaseInsensitive(current, 'style'));
    if (inlineDir) return inlineDir;
    if (current.namespaceURI === SVG_NAMESPACE || current.localName.toLowerCase() === 'svg') {
      const svgDir = normalizeTextDirection(
        getAttributeCaseInsensitive(current, 'direction'),
        false,
      );
      if (svgDir) return svgDir;
    }
  }
  const docDir = normalizeTextDirection(source?.ownerDocument?.dir, true);
  return docDir ?? undefined;
}

const SVG_NON_RENDERED_SUBTREE_TAGS = new Set([
  'defs',
  'symbol',
  'clippath',
  'mask',
  'pattern',
  'marker',
  'metadata',
  'script',
  'style',
]);

function resolveElementAriaLabelledByWithSource(element: Element): {
  text: string;
  source: Element | null;
} {
  const ids = (element.getAttribute('aria-labelledby') ?? '').trim().split(/\s+/).filter(Boolean);
  if (ids.length === 0) return { text: '', source: null };
  const ownerDoc = element.ownerDocument;
  const parts: string[] = [];
  let firstSource: Element | null = null;
  for (const id of ids) {
    const referenced = ownerDoc?.getElementById(id) ?? null;
    const text = referenced?.textContent ?? '';
    if (text) {
      if (!firstSource && normalizePassageText(text)) {
        firstSource = referenced;
      }
      parts.push(text);
    }
  }
  return {
    text: parts.join(' '),
    source: firstSource,
  };
}

function resolveElementAriaLabelledBy(element: Element): string {
  return resolveElementAriaLabelledByWithSource(element).text;
}

function isSkippedSvgSubtreeElement(element: Element): boolean {
  const tag = (element.localName || element.tagName).toLowerCase();
  if (SVG_NON_RENDERED_SUBTREE_TAGS.has(tag)) return true;
  if (element.hasAttribute('hidden') || element.hasAttribute('inert')) return true;
  if ((element as HTMLElement).inert) return true;
  return (element.getAttribute('aria-hidden') ?? '').trim().toLowerCase() === 'true';
}

function findRenderedSvgDescriptionElement(
  svg: Element,
  targetTag: 'title' | 'desc',
): { text: string; element: Element } | null {
  const stack: Element[] = [];
  for (let i = svg.children.length - 1; i >= 0; i -= 1) {
    const child = svg.children[i];
    if (child) stack.push(child);
  }
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (isSkippedSvgSubtreeElement(node)) continue;
    const tag = (node.localName || node.tagName).toLowerCase();
    if (tag === targetTag) {
      const text = normalizePassageText(node.textContent ?? '');
      if (text) return { text, element: node };
      continue;
    }
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      const child = node.children[i];
      if (child) stack.push(child);
    }
  }
  return null;
}

function collectRenderedSvgTextPieces(node: Node, pieces: string[]): void {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === Node.TEXT_NODE) {
      const text = normalizePassageText(child.nodeValue ?? '');
      if (text) pieces.push(text);
      continue;
    }
    if (child.nodeType === Node.ELEMENT_NODE) {
      const element = child as Element;
      if (isSkippedSvgSubtreeElement(element)) continue;
      collectRenderedSvgTextPieces(element, pieces);
    }
  }
}

function extractRenderedSvgTextWithSource(svg: Element): {
  text: string;
  source: Element | null;
} {
  const pieces: string[] = [];
  let firstSource: Element | null = null;
  const walk = (parent: Element): void => {
    for (let i = 0; i < parent.children.length; i += 1) {
      const child = parent.children[i]!;
      if (isSkippedSvgSubtreeElement(child)) continue;
      const tag = (child.localName || child.tagName).toLowerCase();
      if (tag === 'text') {
        const beforeCount = pieces.length;
        collectRenderedSvgTextPieces(child, pieces);
        if (!firstSource && pieces.length > beforeCount) {
          firstSource = child;
        }
        continue;
      }
      walk(child);
    }
  };
  walk(svg);
  return { text: pieces.join(' '), source: firstSource };
}

export interface ExtractedIllustrationMetadata {
  alt: string;
  altLang?: string | undefined;
  altDir?: ReaderTextDirection | undefined;
  caption: string;
  captionLang?: string | undefined;
  captionDir?: ReaderTextDirection | undefined;
}

export function extractIllustrationText(
  element: Element,
  fallbackLanguage?: string | null | undefined,
): ExtractedIllustrationMetadata {
  const authoredAriaLabel = element.hasAttribute(ILLUSTRATION_FALLBACK_LABEL_ATTR)
    ? ''
    : (element.getAttribute('aria-label') ?? '').trim();
  const labelledBy = resolveElementAriaLabelledByWithSource(element);
  let rawAlt = '';
  let altSource: Element | null = null;
  if (element.localName === 'img') {
    const explicitAlt = (element.getAttribute('alt') ?? '').trim();
    if (explicitAlt) {
      rawAlt = explicitAlt;
      altSource = element;
    } else if (authoredAriaLabel) {
      rawAlt = authoredAriaLabel;
      altSource = element;
    } else if (labelledBy.text.trim()) {
      rawAlt = labelledBy.text;
      altSource = labelledBy.source ?? element;
    }
  } else if (element.localName === 'svg') {
    if (authoredAriaLabel) {
      rawAlt = authoredAriaLabel;
      altSource = element;
    } else if (labelledBy.text.trim()) {
      rawAlt = labelledBy.text;
      altSource = labelledBy.source ?? element;
    } else {
      const titleMatch = findRenderedSvgDescriptionElement(element, 'title');
      if (titleMatch) {
        rawAlt = titleMatch.text;
        altSource = titleMatch.element;
      } else {
        const descMatch = findRenderedSvgDescriptionElement(element, 'desc');
        if (descMatch) {
          rawAlt = descMatch.text;
          altSource = descMatch.element;
        } else {
          const renderedText = extractRenderedSvgTextWithSource(element);
          if (renderedText.text) {
            rawAlt = renderedText.text;
            altSource = renderedText.source ?? element;
          }
        }
      }
    }
  }

  const alt = normalizePassageText(rawAlt);
  const resolvedAltSource = alt ? unwrapSingleTextWrapper(altSource, alt) : null;
  const altLang = resolvedAltSource
    ? resolveAncestorLanguage(resolvedAltSource, fallbackLanguage)
    : undefined;
  const altDir = resolvedAltSource ? resolveAncestorDirection(resolvedAltSource) : undefined;

  const figure = element.closest('figure');
  const figcaption = figure?.querySelector('figcaption') ?? null;
  const caption = normalizePassageText(figcaption?.textContent ?? '');
  const resolvedCaptionSource = caption ? unwrapSingleTextWrapper(figcaption, caption) : null;
  const captionLang = resolvedCaptionSource
    ? resolveAncestorLanguage(resolvedCaptionSource, fallbackLanguage)
    : undefined;
  const captionDir = resolvedCaptionSource
    ? resolveAncestorDirection(resolvedCaptionSource)
    : undefined;

  return {
    alt,
    ...(altLang ? { altLang } : {}),
    ...(altDir ? { altDir } : {}),
    caption,
    ...(captionLang ? { captionLang } : {}),
    ...(captionDir ? { captionDir } : {}),
  };
}

function resolveIllustrationMediaRoot(element: Element): FocusableContentElement | null {
  if (element.localName === 'img') return element as HTMLImageElement;
  if (element.localName === 'svg') {
    let rootSvg = element;
    while (rootSvg.parentElement?.closest?.('svg')) {
      rootSvg = rootSvg.parentElement.closest('svg')!;
    }
    return rootSvg as SVGElement;
  }
  return null;
}

function isDecorativeOrHiddenIllustration(element: Element): boolean {
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (current.hasAttribute('hidden') || current.hasAttribute('inert')) return true;
    if ((current as HTMLElement).inert) return true;
    if ((current.getAttribute('aria-hidden') ?? '').trim().toLowerCase() === 'true') {
      return true;
    }
  }
  const rawRole = (element.getAttribute('role') ?? '').trim().toLowerCase();
  if (rawRole) {
    const primaryRole = rawRole.split(/\s+/)[0];
    if (primaryRole === 'presentation' || primaryRole === 'none') {
      return true;
    }
  }
  if (element.localName === 'img' && element.hasAttribute('alt')) {
    const explicitAlt = (element.getAttribute('alt') ?? '').trim();
    if (!explicitAlt) {
      const ariaLabel = element.hasAttribute(ILLUSTRATION_FALLBACK_LABEL_ATTR)
        ? ''
        : (element.getAttribute('aria-label') ?? '').trim();
      const labelledBy = resolveElementAriaLabelledBy(element).trim();
      if (!ariaLabel && !labelledBy) {
        return true;
      }
    }
  }
  return false;
}

function hasSafeIllustrationImageSource(
  img: HTMLImageElement,
  doc: Document,
  win?: Window | null,
): boolean {
  const rawSrc = img.getAttribute('src')?.trim() ?? '';
  const currentSrc = img.currentSrc?.trim() || '';
  const chosen = currentSrc || rawSrc;
  if (!chosen) return false;
  if (SAFE_DATA_IMAGE.test(chosen)) return true;
  return isSafeEpubReference(rawSrc || chosen, 'resource') && isLocalContentUrl(chosen, doc, win);
}

function isStandaloneIllustrationElement(
  element: Element,
  doc: Document,
  win?: Window | null,
): element is FocusableContentElement {
  if (element.localName !== 'img' && element.localName !== 'svg') return false;
  if (element.classList?.contains('turnleaf-highlight-layer')) return false;
  if (element.localName === 'svg' && element.parentElement?.closest?.('svg')) return false;
  if (element.parentElement?.closest?.(INTERACTIVE_ILLUSTRATION_ANCESTOR_SELECTOR)) return false;
  if (isDecorativeOrHiddenIllustration(element)) return false;
  if (element.localName === 'img') {
    return hasSafeIllustrationImageSource(element as HTMLImageElement, doc, win);
  }
  return true;
}
function parseSvgPixelAttribute(value: string | null): number {
  if (!value) return 0;
  const match = value.match(SVG_DIMENSION_PATTERN);
  if (!match?.[1]) return 0;
  const parsed = Number.parseFloat(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function measureSvgDimensions(svg: Element): { naturalWidth: number; naturalHeight: number } {
  let viewBoxWidth = 0;
  let viewBoxHeight = 0;
  const viewBoxAttr = svg.getAttribute('viewBox');
  if (viewBoxAttr) {
    const parts = viewBoxAttr
      .trim()
      .split(/[\s,]+/)
      .map((part) => Number.parseFloat(part));
    if (
      parts.length === 4 &&
      parts.every((part) => Number.isFinite(part)) &&
      (parts[2] ?? 0) > 0 &&
      (parts[3] ?? 0) > 0
    ) {
      viewBoxWidth = parts[2]!;
      viewBoxHeight = parts[3]!;
    }
  }
  const attrWidth = parseSvgPixelAttribute(svg.getAttribute('width'));
  const attrHeight = parseSvgPixelAttribute(svg.getAttribute('height'));
  const rect = typeof svg.getBoundingClientRect === 'function' ? svg.getBoundingClientRect() : null;
  const rectWidth = rect && rect.width > 0 ? rect.width : 0;
  const rectHeight = rect && rect.height > 0 ? rect.height : 0;
  return {
    naturalWidth: Math.max(1, Math.round(viewBoxWidth || attrWidth || rectWidth || 800)),
    naturalHeight: Math.max(1, Math.round(viewBoxHeight || attrHeight || rectHeight || 600)),
  };
}

const SVG_CURRENT_COLOR_ATTRS = [
  'fill',
  'stroke',
  'stop-color',
  'flood-color',
  'lighting-color',
  'color',
] as const;

const SVG_PAINTED_TAGS = new Set([
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'use',
]);

const SVG_NON_RENDERED_ANCESTOR_TAGS = new Set([
  'defs',
  'clippath',
  'mask',
  'pattern',
  'symbol',
  'metadata',
  'title',
  'desc',
  'script',
  'style',
]);

const NAMED_SVG_COLORS: Readonly<Record<string, RgbColor>> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  dimgray: [105, 105, 105],
  dimgrey: [105, 105, 105],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  darkgray: [169, 169, 169],
  darkgrey: [169, 169, 169],
  silver: [192, 192, 192],
  lightgray: [211, 211, 211],
  lightgrey: [211, 211, 211],
  darkslategray: [47, 79, 79],
  darkslategrey: [47, 79, 79],
  slategray: [112, 128, 144],
  slategrey: [112, 128, 144],
  navy: [0, 0, 128],
  darkblue: [0, 0, 139],
  midnightblue: [25, 25, 112],
  maroon: [128, 0, 0],
  darkred: [139, 0, 0],
  darkgreen: [0, 100, 0],
  indigo: [75, 0, 130],
  purple: [128, 0, 128],
  brown: [165, 42, 42],
  red: [255, 0, 0],
  blue: [0, 0, 255],
  green: [0, 128, 0],
  yellow: [255, 255, 0],
  orange: [255, 165, 0],
  cyan: [0, 255, 255],
  magenta: [255, 0, 255],
};

function parseNamedOrCssColor(raw: string): RgbColor | null {
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized === 'none' || normalized === 'transparent') return null;
  if (Object.hasOwn(NAMED_SVG_COLORS, normalized)) {
    return NAMED_SVG_COLORS[normalized]!;
  }
  const withAlpha = parseCssColorWithAlpha(raw);
  if (!withAlpha || withAlpha.alpha <= 0.05) return null;
  return withAlpha.rgb;
}

interface AuthorSvgPaintRule {
  selectorText: string;
  stroke: string;
  fill: string;
  stopColor: string;
  color: string;
}

function readDeclarationFromCssBody(body: string, prop: string): string {
  const escapedProp = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:^|;)\\s*${escapedProp}\\s*:\\s*([^;!}]+)`, 'gi');
  let lastValue = '';
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const candidate = match[1]?.trim() ?? '';
    if (candidate) lastValue = candidate;
  }
  return lastValue;
}

function splitTopLevelCssStatements(
  cssText: string,
): Array<
  { kind: 'statement'; raw: string } | { kind: 'block'; raw: string; prelude: string; body: string }
> {
  const statements: Array<
    | { kind: 'statement'; raw: string }
    | { kind: 'block'; raw: string; prelude: string; body: string }
  > = [];
  let start = 0;
  let braceStart = -1;
  let depth = 0;
  let i = 0;
  while (i < cssText.length) {
    const ch = cssText[i]!;
    if (ch === '/' && cssText[i + 1] === '*') {
      const endComment = cssText.indexOf('*/', i + 2);
      i = endComment < 0 ? cssText.length : endComment + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < cssText.length) {
        if (cssText[i] === '\\') {
          i += 2;
          continue;
        }
        if (cssText[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '{') {
      if (depth === 0) braceStart = i;
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && braceStart >= start) {
          const raw = cssText.slice(start, i + 1).trim();
          const prelude = cssText.slice(start, braceStart).trim();
          const body = cssText.slice(braceStart + 1, i);
          if (raw) {
            statements.push({ kind: 'block', raw, prelude, body });
          }
          start = i + 1;
          braceStart = -1;
        }
      }
      i += 1;
      continue;
    }
    if (ch === ';' && depth === 0) {
      const raw = cssText.slice(start, i + 1).trim();
      if (raw) {
        statements.push({ kind: 'statement', raw });
      }
      start = i + 1;
    }
    i += 1;
  }
  return statements;
}

function selectorMatchesSvgSubtree(selectorList: string, svgRoot: Element): boolean {
  const cleaned = selectorList.replace(/\/\*[\s\S]*?\*\//g, '').trim();
  if (!cleaned) return false;
  try {
    if (svgRoot.matches(cleaned) || svgRoot.querySelector(cleaned) !== null) {
      return true;
    }
  } catch {
    // Fall through to per-selector probing when pseudo-elements or forgiving selectors are present.
  }
  const parts: string[] = [];
  let partStart = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < cleaned.length) {
        if (cleaned[i] === '\\') {
          i += 2;
          continue;
        }
        if (cleaned[i] === quote) break;
        i += 1;
      }
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      parts.push(cleaned.slice(partStart, i).trim());
      partStart = i + 1;
    }
  }
  parts.push(cleaned.slice(partStart).trim());

  for (const rawPart of parts) {
    const probe = rawPart.replace(/(?:::?[a-z-]+(?:\([^)]*\))?)+\s*$/i, '').trim() || rawPart;
    if (!probe) continue;
    try {
      if (svgRoot.matches(probe) || svgRoot.querySelector(probe) !== null) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

function filterCssRulesForSvg(cssText: string, svgRoot: Element): string {
  const statements = splitTopLevelCssStatements(cssText);
  if (statements.length === 0) return '';
  const kept: string[] = [];
  for (const stmt of statements) {
    if (stmt.kind === 'statement') {
      kept.push(stmt.raw);
      continue;
    }
    const cleanPrelude = stmt.prelude.replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (cleanPrelude.startsWith('@')) {
      if (/^@(?:media|supports|layer)\b/i.test(cleanPrelude)) {
        const inner = filterCssRulesForSvg(stmt.body, svgRoot);
        if (inner.trim()) {
          kept.push(`${stmt.prelude.trim()} {\n${inner}\n}`);
        }
      } else {
        kept.push(stmt.raw);
      }
      continue;
    }
    if (selectorMatchesSvgSubtree(cleanPrelude, svgRoot)) {
      kept.push(stmt.raw);
    }
  }
  return kept.join('\n');
}

function collectAuthorSvgStyleRulesFromCss(cssText: string, out: AuthorSvgPaintRule[]): void {
  for (const stmt of splitTopLevelCssStatements(cssText)) {
    if (stmt.kind !== 'block') continue;
    const cleanPrelude = stmt.prelude.replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (!cleanPrelude) continue;
    if (cleanPrelude.startsWith('@')) {
      if (
        /^@(?:media|supports|layer)\b/i.test(cleanPrelude) &&
        !/^@media\s+not\s+all\b/i.test(cleanPrelude)
      ) {
        collectAuthorSvgStyleRulesFromCss(stmt.body, out);
      }
      continue;
    }
    const cleanBody = stmt.body.replace(/\/\*[\s\S]*?\*\//g, '');
    const stroke = readDeclarationFromCssBody(cleanBody, 'stroke');
    const fill = readDeclarationFromCssBody(cleanBody, 'fill');
    const stopColor = readDeclarationFromCssBody(cleanBody, 'stop-color');
    const color = readDeclarationFromCssBody(cleanBody, 'color');
    if (stroke || fill || stopColor || color) {
      out.push({ selectorText: cleanPrelude, stroke, fill, stopColor, color });
    }
  }
}

function collectAuthorSvgStyleRules(
  document: Document,
  publisherStyles: boolean,
): AuthorSvgPaintRule[] {
  if (!publisherStyles) return [];
  const rules: AuthorSvgPaintRule[] = [];
  const visitedSheets = new Set<CSSStyleSheet>();

  const collectFromRuleList = (ruleList: CSSRuleList): void => {
    for (let i = 0; i < ruleList.length; i += 1) {
      const rule = ruleList[i];
      if (!rule) continue;
      if ('selectorText' in rule && 'style' in rule) {
        const styleRule = rule as CSSStyleRule;
        const stroke = styleRule.style.getPropertyValue('stroke')?.trim() ?? '';
        const fill = styleRule.style.getPropertyValue('fill')?.trim() ?? '';
        const stopColor = styleRule.style.getPropertyValue('stop-color')?.trim() ?? '';
        const color = styleRule.style.getPropertyValue('color')?.trim() ?? '';
        if (stroke || fill || stopColor || color) {
          rules.push({
            selectorText: styleRule.selectorText,
            stroke,
            fill,
            stopColor,
            color,
          });
        }
      } else if ('cssRules' in rule) {
        const grouping = rule as CSSGroupingRule & { media?: MediaList };
        const mediaText = grouping.media?.mediaText?.trim().toLowerCase() ?? '';
        if (mediaText === 'not all') continue;
        try {
          collectFromRuleList(grouping.cssRules);
        } catch {
          // Ignore unreadable nested rules.
        }
      }
    }
  };

  if (document.styleSheets) {
    for (let i = 0; i < document.styleSheets.length; i += 1) {
      const sheet = document.styleSheets[i];
      if (!sheet || sheet.disabled) continue;
      const owner = sheet.ownerNode as Element | null;
      if (owner) {
        if (isInternalReaderStyleElement(owner)) continue;
        if ((owner as HTMLStyleElement | HTMLLinkElement).disabled) continue;
        if ((owner.getAttribute('media') ?? '').trim().toLowerCase() === 'not all') continue;
      }
      visitedSheets.add(sheet);
      try {
        collectFromRuleList(sheet.cssRules);
      } catch {
        // Cross-origin or detached stylesheet; fall back to inline <style> text below.
      }
    }
  }

  if (typeof document.querySelectorAll === 'function') {
    for (const styleEl of document.querySelectorAll('style')) {
      if (isInternalReaderStyleElement(styleEl)) continue;
      if ((styleEl as HTMLStyleElement).disabled) continue;
      if ((styleEl.getAttribute('media') ?? '').trim().toLowerCase() === 'not all') continue;
      const sheet = (styleEl as HTMLStyleElement).sheet;
      if (sheet && visitedSheets.has(sheet)) continue;
      const cssText = styleEl.textContent?.trim() ?? '';
      if (!cssText) continue;
      collectAuthorSvgStyleRulesFromCss(cssText, rules);
    }
  }

  return rules;
}

function matchAuthorSvgProperty(
  element: Element,
  authorRules: readonly AuthorSvgPaintRule[],
  prop: 'stroke' | 'fill' | 'stopColor' | 'color',
): string {
  let matched = '';
  for (let i = 0; i < authorRules.length; i += 1) {
    const rule = authorRules[i]!;
    const val = rule[prop];
    if (!val) continue;
    try {
      if (element.matches(rule.selectorText)) {
        matched = val;
      }
    } catch {
      continue;
    }
  }
  return matched;
}

function resolveSvgElementColor(
  element: Element,
  rootSvg: Element,
  authorRules: readonly AuthorSvgPaintRule[],
  fallbackRgb: RgbColor,
  isDarkMode: boolean,
): RgbColor {
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (isDarkMode && current === rootSvg) break;
    const inlineColor =
      (current as Element & { style?: CSSStyleDeclaration }).style
        ?.getPropertyValue('color')
        ?.trim() ?? '';
    if (
      inlineColor &&
      inlineColor.toLowerCase() !== 'inherit' &&
      !/^currentcolor$/i.test(inlineColor)
    ) {
      const parsedInline = parseNamedOrCssColor(inlineColor);
      if (parsedInline) return parsedInline;
    }
    const ruleColor = matchAuthorSvgProperty(current, authorRules, 'color');
    if (ruleColor && ruleColor.toLowerCase() !== 'inherit' && !/^currentcolor$/i.test(ruleColor)) {
      const parsedRule = parseNamedOrCssColor(ruleColor);
      if (parsedRule) return parsedRule;
    }
    const attrColor = current.getAttribute('color')?.trim() ?? '';
    if (attrColor && attrColor.toLowerCase() !== 'inherit' && !/^currentcolor$/i.test(attrColor)) {
      const parsedAttr = parseNamedOrCssColor(attrColor);
      if (parsedAttr) return parsedAttr;
    }
    if (current === rootSvg) break;
  }
  return fallbackRgb;
}

function resolveSvgPaintToken(
  element: Element,
  rootSvg: Element,
  prop: 'stroke' | 'fill',
  authorRules: readonly AuthorSvgPaintRule[],
  isDarkMode: boolean,
): string | null {
  for (let current: Element | null = element; current; current = current.parentElement) {
    const inlineVal =
      (current as Element & { style?: CSSStyleDeclaration }).style
        ?.getPropertyValue(prop)
        ?.trim() ?? '';
    if (inlineVal && inlineVal.toLowerCase() !== 'inherit') {
      return inlineVal;
    }
    const ruleVal = matchAuthorSvgProperty(current, authorRules, prop);
    if (ruleVal && ruleVal.toLowerCase() !== 'inherit') {
      return ruleVal;
    }
    const attrVal = current.getAttribute(prop)?.trim() ?? '';
    if (attrVal && attrVal.toLowerCase() !== 'inherit') {
      return attrVal;
    }
    if (current === rootSvg) break;
  }
  if (prop !== 'fill') return null;
  const tag = element.localName.toLowerCase();
  if (tag === 'line') return null;
  if (
    isDarkMode &&
    (tag === 'text' || (tag === 'tspan' && Boolean(element.closest('text:not([fill])'))))
  ) {
    return 'currentColor';
  }
  return '#000000';
}

function svgUsesCurrentColor(rootSvg: Element): boolean {
  for (const node of [rootSvg, ...rootSvg.querySelectorAll('*')]) {
    for (const attr of SVG_CURRENT_COLOR_ATTRS) {
      if (/^currentcolor$/i.test(node.getAttribute(attr)?.trim() ?? '')) return true;
    }
    if (/\bcurrentcolor\b/i.test(node.getAttribute('style') ?? '')) return true;
    if (
      node.localName.toLowerCase() === 'style' &&
      /\bcurrentcolor\b/i.test(node.textContent ?? '')
    ) {
      return true;
    }
  }
  return false;
}

function svgNeedsLightSurface(
  rootSvg: Element,
  authorRules: readonly AuthorSvgPaintRule[],
  darkBgRgb: RgbColor,
  fallbackTextRgb: RgbColor,
  isDarkMode: boolean,
): boolean {
  const whiteRgb: RgbColor = [255, 255, 255];
  const isDarkInkOnDarkSurface = (rgb: RgbColor): boolean =>
    contrastRatio(rgb, darkBgRgb) < 3 && contrastRatio(rgb, whiteRgb) >= 4.5;
  const isInsideNonRendered = (node: Element): boolean => {
    for (let cur = node.parentElement; cur && cur !== rootSvg; cur = cur.parentElement) {
      if (SVG_NON_RENDERED_ANCESTOR_TAGS.has(cur.localName.toLowerCase())) return true;
    }
    return false;
  };

  for (const stop of rootSvg.querySelectorAll('stop')) {
    const rawStop =
      (stop as Element & { style?: CSSStyleDeclaration }).style
        ?.getPropertyValue('stop-color')
        ?.trim() ||
      matchAuthorSvgProperty(stop, authorRules, 'stopColor') ||
      stop.getAttribute('stop-color')?.trim() ||
      '';
    if (!rawStop) continue;
    const stopRgb = /^currentcolor$/i.test(rawStop)
      ? resolveSvgElementColor(stop, rootSvg, authorRules, fallbackTextRgb, isDarkMode)
      : parseNamedOrCssColor(rawStop);
    if (stopRgb && isDarkInkOnDarkSurface(stopRgb)) {
      return true;
    }
  }

  for (const node of [rootSvg, ...rootSvg.querySelectorAll('*')]) {
    const tag = node.localName.toLowerCase();
    if (!SVG_PAINTED_TAGS.has(tag) || isInsideNonRendered(node)) continue;
    const inlineDisplay = node.getAttribute('display')?.trim().toLowerCase();
    const inlineVisibility = node.getAttribute('visibility')?.trim().toLowerCase();
    if (inlineDisplay === 'none' || inlineVisibility === 'hidden') continue;
    const opacityAttr = node.getAttribute('opacity')?.trim();
    if (opacityAttr !== undefined && opacityAttr !== null && Number(opacityAttr) === 0) continue;

    const currentColorRgb = resolveSvgElementColor(
      node,
      rootSvg,
      authorRules,
      fallbackTextRgb,
      isDarkMode,
    );

    for (const prop of ['stroke', 'fill'] as const) {
      const opacityToken = node.getAttribute(`${prop}-opacity`)?.trim();
      if (opacityToken !== undefined && opacityToken !== null && Number(opacityToken) === 0) {
        continue;
      }
      if (prop === 'stroke') {
        const widthToken = node.getAttribute('stroke-width')?.trim();
        if (
          widthToken !== undefined &&
          widthToken !== null &&
          parseSvgPixelAttribute(widthToken) === 0 &&
          widthToken.startsWith('0')
        ) {
          continue;
        }
      }
      const token = resolveSvgPaintToken(node, rootSvg, prop, authorRules, isDarkMode);
      if (!token) continue;
      const lower = token.trim().toLowerCase();
      if (lower === 'none' || lower === 'transparent' || lower.startsWith('url(')) continue;
      const paintRgb = lower === 'currentcolor' ? currentColorRgb : parseNamedOrCssColor(token);
      if (paintRgb && isDarkInkOnDarkSurface(paintRgb)) {
        return true;
      }
    }
  }

  return false;
}

function resolveLightDiagramPlateHex(lightPalette: ResolvedReaderPalette): string {
  const lightBgRgb = parseCssColor(lightPalette.background) ?? [255, 255, 255];
  return formatHexColor(blendRgb([255, 255, 255], lightBgRgb, 0.65));
}

function blobToDataUrl(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

async function inlineLocalSvgImages(
  svg: Element,
  sourceDoc: Document,
  sourceWindow?: Window | null,
): Promise<void> {
  const images = [...svg.querySelectorAll('image')];
  await Promise.all(
    images.map(async (image) => {
      const hrefAttr = image.hasAttribute('href')
        ? 'href'
        : image.hasAttribute('xlink:href')
          ? 'xlink:href'
          : null;
      if (!hrefAttr) return;
      const rawHref = image.getAttribute(hrefAttr) ?? '';
      if (!rawHref || SAFE_DATA_IMAGE.test(rawHref.trim())) return;
      if (
        !isSafeEpubReference(rawHref, 'resource') ||
        !isLocalContentUrl(rawHref, sourceDoc, sourceWindow)
      ) {
        image.removeAttribute('href');
        image.removeAttribute('xlink:href');
        return;
      }
      try {
        const resolved = new URL(rawHref, resolveDocumentBaseUri(sourceDoc, sourceWindow));
        const response = await fetch(resolved);
        if (!response.ok) return;
        const blob = await response.blob();
        if (!blob.type.toLowerCase().startsWith('image/')) {
          image.removeAttribute('href');
          image.removeAttribute('xlink:href');
          return;
        }
        const dataUrl = await blobToDataUrl(blob);
        if (dataUrl && SAFE_DATA_IMAGE.test(dataUrl)) {
          image.setAttribute('href', dataUrl);
          if (image.hasAttribute('xlink:href')) image.setAttribute('xlink:href', dataUrl);
        }
      } catch {
        // Keep safe local reference if fetch is unavailable in test environments.
      }
    }),
  );
}

function decodeDataStylesheet(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length > MAX_CSS_DATA_URI_LENGTH || !SAFE_DATA_STYLESHEET.test(trimmed)) {
    return null;
  }
  const separator = trimmed.indexOf(',');
  const metadata = trimmed.slice(0, separator).toLowerCase();
  const body = trimmed.slice(separator + 1);
  try {
    if (metadata.endsWith(';base64')) {
      if (!BASE64_PAYLOAD.test(body)) return null;
      const decoded = atob(body.replace(/[\t\r\n ]+/g, ''));
      return UNSAFE_CSS_CONTROL_CHARACTER.test(decoded) ? null : decoded;
    }
    if (hasUnsafeControl(body)) return null;
    const decoded = decodeURIComponent(body);
    return UNSAFE_CSS_CONTROL_CHARACTER.test(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

export interface StylesheetResolveContext {
  depth?: number | undefined;
  budget?: CssSanitizeBudget | undefined;
}
export type StylesheetCache = Map<string, Promise<string | null>>;
export type StylesheetResolver = (
  href: string,
  document: Document,
  context?: StylesheetResolveContext | undefined,
) => Promise<string | null>;

function rememberCachedStylesheet(
  key: string,
  loader: () => Promise<string | null>,
  cache: StylesheetCache,
): Promise<string | null> {
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }
  let rawRequest: Promise<string | null>;
  try {
    rawRequest = loader();
  } catch (error) {
    if (error instanceof CssComplexityLimitError || isAbortedSpineSanitizeError(error)) {
      return Promise.reject(error);
    }
    return Promise.resolve(null);
  }
  const request = rawRequest.then(
    (stylesheet) => {
      if (stylesheet === null && cache.get(key) === request) {
        cache.delete(key);
      }
      return stylesheet;
    },
    (error: unknown) => {
      if (cache.get(key) === request) {
        cache.delete(key);
      }
      if (error instanceof CssComplexityLimitError || isAbortedSpineSanitizeError(error)) {
        throw error;
      }
      return null;
    },
  );
  if (cache.size >= MAX_STYLESHEET_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, request);
  return request;
}

function resolveSameHostUrl(reference: string, baseUrl: URL): URL | null {
  try {
    const resolved = new URL(reference, baseUrl);
    return resolved.protocol === baseUrl.protocol && resolved.host === baseUrl.host
      ? resolved
      : null;
  } catch {
    return null;
  }
}

async function resolveLocalStylesheet(
  stylesheetUrl: URL,
  visited: ReadonlySet<string>,
  depth = 0,
  cssBudget: CssSanitizeBudget = createCssSanitizeBudget(),
): Promise<string | null> {
  if (depth > MAX_STYLESHEET_IMPORT_DEPTH) {
    throw new CssComplexityLimitError();
  }
  let raw: string;
  try {
    const response = await fetch(stylesheetUrl);
    if (!response.ok) return null;
    raw = await response.text();
  } catch {
    return null;
  }
  return sanitizeCssWithImports(
    raw,
    stylesheetUrl.href,
    (reference) => defaultCssResourceResolver(reference, stylesheetUrl.href),
    async (safeTarget, nextDepth, nextBudget) => {
      if (
        nextDepth > MAX_STYLESHEET_IMPORT_DEPTH ||
        nextBudget.imports > MAX_STYLESHEET_IMPORT_COUNT
      ) {
        throw new CssComplexityLimitError();
      }
      if (safeTarget.toLowerCase().startsWith('blob:')) {
        if (!isSameOriginBlobUrl(safeTarget, stylesheetUrl.href)) return null;
        const importedBlobUrl = new URL(safeTarget);
        if (visited.has(importedBlobUrl.href)) return null;
        return resolveLocalStylesheet(
          importedBlobUrl,
          new Set([...visited, importedBlobUrl.href]),
          nextDepth,
          nextBudget,
        );
      }
      if (stylesheetUrl.protocol === 'blob:') return null;
      const importedUrl = resolveSameHostUrl(safeTarget, stylesheetUrl);
      if (!importedUrl || !isLocalUrlObject(importedUrl, stylesheetUrl.href)) return null;
      if (visited.has(importedUrl.href)) return null;
      return resolveLocalStylesheet(
        importedUrl,
        new Set([...visited, importedUrl.href]),
        nextDepth,
        nextBudget,
      );
    },
    undefined,
    cssBudget,
    depth,
  );
}

async function loadLocalStylesheet(url: URL, cache: StylesheetCache): Promise<string | null> {
  const key = url.href;
  return rememberCachedStylesheet(key, () => resolveLocalStylesheet(url, new Set([key])), cache);
}

function archiveDirectoryOf(pathname: string): string {
  const slashIndex = pathname.lastIndexOf('/');
  return slashIndex >= 0 ? pathname.slice(0, slashIndex + 1) : '/';
}

function relativeArchivePath(fromDirectory: string, toPath: string): string {
  const fromSegments = fromDirectory.split('/').filter(Boolean);
  const toSegments = toPath.split('/').slice(1);
  const toDirectories = toSegments.slice(0, -1);
  const filename = toSegments.at(-1) ?? '';
  let shared = 0;
  while (
    shared < fromSegments.length &&
    shared < toDirectories.length &&
    fromSegments[shared] === toDirectories[shared]
  ) {
    shared += 1;
  }
  const upward = Array.from({ length: fromSegments.length - shared }, () => '..');
  return [...upward, ...toDirectories.slice(shared), filename].filter(Boolean).join('/');
}

function resolveArchiveUrl(reference: string, basePath: string): URL | null {
  try {
    const base = new URL(basePath.startsWith('/') ? basePath : `/${basePath}`, EPUB_ARCHIVE_ORIGIN);
    const resolved = new URL(reference, base);
    return resolved.origin === EPUB_ARCHIVE_ORIGIN ? resolved : null;
  } catch {
    return null;
  }
}

function buildManifestAssetLookup(
  resources: EpubResourcesLike | undefined,
  resolveHref: ((path: string) => string) | undefined,
): { lookup: (archivePathname: string) => string | undefined; cacheKey: string } | undefined {
  if (
    !resources ||
    typeof resolveHref !== 'function' ||
    !Array.isArray(resources.urls) ||
    !Array.isArray(resources.replacementUrls)
  ) {
    return undefined;
  }
  const cssSet = new Set(
    Array.isArray(resources.cssUrls)
      ? resources.cssUrls.filter((entry): entry is string => typeof entry === 'string')
      : [],
  );
  const map = new Map<string, string>();
  const replacementList = resources.replacementUrls as Array<string | undefined>;
  resources.urls.forEach((assetHref, index) => {
    if (typeof assetHref !== 'string' || cssSet.has(assetHref)) return;
    const replacement = replacementList[index];
    if (typeof replacement !== 'string' || !replacement) return;
    try {
      const resolved = resolveHref(assetHref);
      if (typeof resolved !== 'string' || !resolved) return;
      const normalized = resolveArchiveUrl(resolved, '/')?.pathname;
      if (normalized) map.set(normalized, replacement);
    } catch {
      // Ignore malformed manifest entries.
    }
  });
  const entries = [...map.entries()];
  return {
    lookup: (pathname: string) => map.get(pathname),
    cacheKey: JSON.stringify(entries),
  };
}

function resolveResourceManifestHref(
  rawHref: string,
  resolver: ((href: string) => string) | undefined,
): string | null {
  try {
    const resolved = typeof resolver === 'function' ? resolver(rawHref) : rawHref;
    return typeof resolved === 'string' && resolved ? resolved : null;
  } catch {
    return null;
  }
}

interface ArchivedStylesheetOptions {
  baseURI?: string | undefined;
  lookupAssetUrl?: ((archivePathname: string) => string | undefined) | undefined;
  assetUrlCacheKey?: string | undefined;
  isAborted?: (() => boolean) | undefined;
}

function rewriteArchivedCssResource(
  reference: string,
  archive: EpubArchiveLike,
  stylesheetPath: string,
  sectionDirectory: string | null,
  options?: ArchivedStylesheetOptions | undefined,
): string | null {
  const baseURI = options?.baseURI;
  if (!isSafeEpubReference(reference, 'resource', baseURI)) return null;
  const trimmed = reference.trim();
  if (/^data:/i.test(trimmed)) return normalizeCssDataUri(trimmed);
  const decoded = decodedReference(trimmed);
  if (!decoded) return null;
  if (decoded.startsWith('#') || /^[a-z][a-z\d+.-]*:/i.test(decoded)) return decoded;
  const assetUrl = resolveArchiveUrl(decoded, stylesheetPath);
  if (!assetUrl) return null;
  const cachedUrl =
    options?.lookupAssetUrl?.(assetUrl.pathname) ??
    archive.urlCache?.[assetUrl.pathname] ??
    archive.urlCache?.[assetUrl.pathname.slice(1)];
  if (cachedUrl !== undefined) {
    return isSafeEpubReference(cachedUrl, 'resource', baseURI) ? cachedUrl : null;
  }
  return sectionDirectory !== null
    ? relativeArchivePath(sectionDirectory, assetUrl.pathname)
    : null;
}

async function resolveArchivedStylesheet(
  archive: EpubArchiveLike,
  stylesheetPath: string,
  sectionDirectory: string | null,
  visited: ReadonlySet<string>,
  depth = 0,
  options?: ArchivedStylesheetOptions | undefined,
  cssBudget: CssSanitizeBudget = createCssSanitizeBudget(),
): Promise<string | null> {
  if (options?.isAborted?.()) {
    throw createAbortedSpineSanitizeError();
  }
  if (depth > MAX_STYLESHEET_IMPORT_DEPTH) {
    throw new CssComplexityLimitError();
  }
  if (!archive.getText) {
    return null;
  }
  let raw: string | undefined;
  try {
    raw = await archive.getText(stylesheetPath);
  } catch {
    return null;
  }
  if (options?.isAborted?.()) {
    throw createAbortedSpineSanitizeError();
  }
  if (typeof raw !== 'string') return null;

  return sanitizeCssWithImports(
    raw,
    options?.baseURI,
    (reference) =>
      rewriteArchivedCssResource(reference, archive, stylesheetPath, sectionDirectory, options),
    async (safeTarget, nextDepth, nextBudget) => {
      if (options?.isAborted?.()) {
        throw createAbortedSpineSanitizeError();
      }
      if (
        nextDepth > MAX_STYLESHEET_IMPORT_DEPTH ||
        nextBudget.imports > MAX_STYLESHEET_IMPORT_COUNT
      ) {
        throw new CssComplexityLimitError();
      }
      const importedUrl = resolveArchiveUrl(safeTarget, stylesheetPath);
      if (!importedUrl || visited.has(importedUrl.pathname)) {
        return null;
      }
      return resolveArchivedStylesheet(
        archive,
        importedUrl.pathname,
        sectionDirectory,
        new Set([...visited, importedUrl.pathname]),
        nextDepth,
        options,
        nextBudget,
      );
    },
    options?.isAborted,
    cssBudget,
    depth,
  );
}

async function loadArchivedStylesheet(
  archive: EpubArchiveLike,
  stylesheetPath: string,
  sectionDirectory: string | null,
  cache: StylesheetCache,
  options?: ArchivedStylesheetOptions | undefined,
): Promise<string | null> {
  if (options?.isAborted?.()) {
    throw createAbortedSpineSanitizeError();
  }
  if (!archive.getText) return null;
  const archiveUrlEntries = Object.entries(archive.urlCache ?? {});
  const hasCachedUrls = archiveUrlEntries.length > 0;
  const mode = options?.lookupAssetUrl ? 'manifest' : hasCachedUrls ? 'cached' : 'rel';
  const usesMutableAssetUrls = Boolean(options?.lookupAssetUrl || archiveUrlEntries.length > 0);
  const assetUrlCacheKey = usesMutableAssetUrls
    ? JSON.stringify([options?.assetUrlCacheKey ?? null, archiveUrlEntries])
    : '';
  const key = `archive:${mode}:${sectionDirectory ?? 'blob'}->${stylesheetPath}:${assetUrlCacheKey}`;
  return rememberCachedStylesheet(
    key,
    () =>
      resolveArchivedStylesheet(
        archive,
        stylesheetPath,
        sectionDirectory,
        new Set([stylesheetPath]),
        0,
        options,
      ),
    cache,
  );
}

const XHTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const MATHML_NAMESPACE = 'http://www.w3.org/1998/Math/MathML';
const MOZILLA_PARSERERROR_NAMESPACE = 'http://www.mozilla.org/newlayout/xml/parsererror.xml';

const FORBIDDEN_EPUB_ELEMENTS = new Set([
  'animate',
  'animatemotion',
  'animatetransform',
  'annotation-xml',
  'applet',
  'embed',
  'foreignobject',
  'form',
  'frame',
  'frameset',
  'handler',
  'iframe',
  'noembed',
  'noframes',
  'noscript',
  'object',
  'parsererror',
  'plaintext',
  'portal',
  'script',
  'set',
  'sourcetext',
  'template',
  'textarea',
  'xmp',
]);

function isParserErrorElement(element: Element): boolean {
  const localName = element.localName?.toLowerCase() ?? '';
  const tagName = element.tagName?.toLowerCase() ?? '';
  return (
    localName === 'parsererror' ||
    tagName === 'parsererror' ||
    tagName.endsWith(':parsererror') ||
    element.namespaceURI === MOZILLA_PARSERERROR_NAMESPACE
  );
}

function hasDocumentParserError(document: Document): boolean {
  if (!document.documentElement) return true;
  if (isParserErrorElement(document.documentElement)) return true;
  for (const element of document.querySelectorAll('*')) {
    if (isParserErrorElement(element)) return true;
  }
  return false;
}

function resetDocumentToEmptyShell(document: Document): void {
  for (const child of [...document.childNodes]) {
    document.removeChild(child);
  }
  const cleanHtml =
    document.contentType === 'text/html'
      ? document.createElement('html')
      : document.createElementNS(XHTML_NAMESPACE, 'html');
  const cleanHead =
    document.contentType === 'text/html'
      ? document.createElement('head')
      : document.createElementNS(XHTML_NAMESPACE, 'head');
  const cleanPolicy =
    document.contentType === 'text/html'
      ? document.createElement('meta')
      : document.createElementNS(XHTML_NAMESPACE, 'meta');
  cleanPolicy.setAttribute('http-equiv', 'Content-Security-Policy');
  cleanPolicy.setAttribute('content', EPUB_CONTENT_SECURITY_POLICY);
  cleanHead.appendChild(cleanPolicy);
  const cleanBody =
    document.contentType === 'text/html'
      ? document.createElement('body')
      : document.createElementNS(XHTML_NAMESPACE, 'body');
  cleanHtml.appendChild(cleanHead);
  cleanHtml.appendChild(cleanBody);
  document.appendChild(cleanHtml);
}

function enclosingForeignNamespace(element: Element): string | null {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const tag = parent.localName.toLowerCase();
    if (tag === 'svg' && parent.namespaceURI === SVG_NAMESPACE) return SVG_NAMESPACE;
    if (tag === 'math' && parent.namespaceURI === MATHML_NAMESPACE) return MATHML_NAMESPACE;
  }
  return null;
}

function normalizeXmlElementNamespaces(document: Document): void {
  if (document.contentType === 'text/html' || !document.documentElement) return;
  for (const element of [...document.querySelectorAll('*')]) {
    if (!element.isConnected) continue;
    const tag = element.localName.toLowerCase();
    if (FORBIDDEN_EPUB_ELEMENTS.has(tag)) {
      element.remove();
      continue;
    }
    const foreignContainer = enclosingForeignNamespace(element);
    const ns = element.namespaceURI;
    if (foreignContainer === SVG_NAMESPACE) {
      if (ns !== SVG_NAMESPACE) {
        element.remove();
      }
      continue;
    }
    if (foreignContainer === MATHML_NAMESPACE) {
      if (ns !== MATHML_NAMESPACE && ns !== SVG_NAMESPACE) {
        element.remove();
      }
      continue;
    }
    if (ns === XHTML_NAMESPACE || ns === SVG_NAMESPACE || ns === MATHML_NAMESPACE) {
      continue;
    }
    const replacement = document.createElementNS(XHTML_NAMESPACE, tag);
    for (const attribute of [...element.attributes]) {
      if (attribute.name === 'xmlns' || attribute.name.startsWith('xmlns:')) continue;
      try {
        if (isXmlLangAttribute(attribute)) {
          replacement.setAttributeNS(XML_NAMESPACE, 'xml:lang', attribute.value);
        } else {
          replacement.setAttribute(attribute.localName || attribute.name, attribute.value);
        }
      } catch {
        // Drop invalid XML-only qualified attribute names during namespace normalization.
      }
    }
    while (element.firstChild) {
      replacement.appendChild(element.firstChild);
    }
    element.parentNode?.replaceChild(replacement, element);
  }
}

function sanitizeXmlToHtmlHazards(document: Document): void {
  const doctype = document.doctype;
  if (doctype && new XMLSerializer().serializeToString(doctype) !== '<!DOCTYPE html>') {
    doctype.parentNode?.replaceChild(
      document.implementation.createDocumentType('html', '', ''),
      doctype,
    );
  }

  const walker = document.createTreeWalker(
    document,
    NodeFilter.SHOW_COMMENT |
      NodeFilter.SHOW_PROCESSING_INSTRUCTION |
      NodeFilter.SHOW_CDATA_SECTION,
  );
  const unsafeNodes: Node[] = [];
  let current = walker.nextNode();
  while (current) {
    unsafeNodes.push(current);
    current = walker.nextNode();
  }
  for (const node of unsafeNodes) {
    if (node.nodeType === Node.CDATA_SECTION_NODE) {
      node.parentNode?.replaceChild(document.createTextNode(node.nodeValue ?? ''), node);
    } else {
      node.parentNode?.removeChild(node);
    }
  }

  normalizeXmlElementNamespaces(document);
}

function getAttributeCaseInsensitive(element: Element, targetName: string): string | null {
  const direct = element.getAttribute(targetName);
  if (direct !== null) return direct;
  for (const attribute of element.attributes) {
    if (
      attribute.name.toLowerCase() === targetName ||
      attribute.localName.toLowerCase() === targetName
    ) {
      return attribute.value;
    }
  }
  return null;
}

function isStylesheetLink(element: Element): element is HTMLLinkElement {
  return (
    element.localName.toLowerCase() === 'link' &&
    (getAttributeCaseInsensitive(element, 'rel') ?? '')
      .toLowerCase()
      .split(/\s+/)
      .includes('stylesheet')
  );
}

async function sanitizeStylesheets(
  document: Document,
  resolveStylesheet: StylesheetResolver,
): Promise<void> {
  const links = [...document.querySelectorAll('*')].filter(isStylesheetLink);
  await Promise.all(
    links.map(async (link) => {
      const href = (getAttributeCaseInsensitive(link, 'href') ?? '').trim();
      if (!href) {
        link.remove();
        return;
      }
      const placeholder = document.createComment('');
      link.replaceWith(placeholder);
      let stylesheet: string | null;
      try {
        if (SAFE_DATA_STYLESHEET.test(href) && href.length > MAX_CSS_DATA_URI_LENGTH) {
          throw new CssComplexityLimitError();
        }
        const embedded = decodeDataStylesheet(href);
        stylesheet =
          embedded !== null
            ? await sanitizeCssWithImports(
                embedded,
                document.baseURI,
                (reference) => defaultCssResourceResolver(reference, document.baseURI),
                (safeTarget, nextDepth, nextBudget) =>
                  resolveStylesheet(safeTarget, document, {
                    depth: nextDepth,
                    budget: nextBudget,
                  }),
              )
            : await resolveStylesheet(href, document);
      } catch (error) {
        if (!(error instanceof CssComplexityLimitError)) {
          placeholder.remove();
          throw error;
        }
        stylesheet = null;
      }
      if (stylesheet?.trim()) {
        const style = createEpubElement(document, 'style');
        style.textContent = stylesheet;
        placeholder.replaceWith(style);
      } else {
        placeholder.remove();
      }
    }),
  );
}

function installEpubContentPolicy(document: Document): void {
  const head =
    document.head ??
    [...document.documentElement.children].find(
      (element) => element.localName.toLowerCase() === 'head',
    ) ??
    document.documentElement.insertBefore(
      createEpubElement(document, 'head'),
      document.documentElement.firstChild,
    );
  const existing = [...head.children].find(
    (element) =>
      element.localName.toLowerCase() === 'meta' &&
      getAttributeCaseInsensitive(element, 'http-equiv')?.toLowerCase() ===
        'content-security-policy' &&
      getAttributeCaseInsensitive(element, 'content') === EPUB_CONTENT_SECURITY_POLICY,
  );
  if (existing) {
    if (head.firstElementChild !== existing) head.prepend(existing);
    return;
  }
  const policy = createEpubElement(document, 'meta');
  policy.setAttribute('http-equiv', 'Content-Security-Policy');
  policy.setAttribute('content', EPUB_CONTENT_SECURITY_POLICY);
  head.prepend(policy);
}

function isSafeBaseReference(value: string, document: Document): boolean {
  const decoded = decodedReference(value);
  if (!decoded) return false;
  if (!/^[a-z][a-z\d+.-]*:/i.test(decoded)) {
    return !decoded.startsWith('/') && !decoded.startsWith('\\');
  }
  return isLocalContentUrl(decoded, document);
}

function stripReservedEpubStyleIds(document: Document): void {
  document.querySelectorAll<HTMLElement>('*').forEach((element) => {
    for (const attribute of [...element.attributes]) {
      if (
        (attribute.name.toLowerCase() === 'id' || attribute.localName.toLowerCase() === 'id') &&
        attribute.value.startsWith(EPUBJS_THEME_STYLE_PREFIX)
      ) {
        element.removeAttribute(attribute.name);
      }
    }
  });
}

function assertSafeHtmlReparse(document: Document): void {
  if (
    document.contentType === 'text/html' ||
    typeof XMLSerializer === 'undefined' ||
    typeof DOMParser === 'undefined'
  ) {
    return;
  }
  const serialized = new XMLSerializer().serializeToString(document);
  const reparsed = new DOMParser().parseFromString(serialized, 'text/html');
  if (hasDocumentParserError(reparsed)) {
    throw new ReaderMessageError(
      { key: 'reader.error.epubSecurityVerificationFailed' },
      'EPUB XHTML failed HTML reparse safety verification.',
    );
  }
  const firstHeadChild = reparsed.head?.firstElementChild;
  if (
    !firstHeadChild ||
    firstHeadChild.localName.toLowerCase() !== 'meta' ||
    getAttributeCaseInsensitive(firstHeadChild, 'http-equiv')?.toLowerCase() !==
      'content-security-policy' ||
    getAttributeCaseInsensitive(firstHeadChild, 'content') !== EPUB_CONTENT_SECURITY_POLICY
  ) {
    throw new ReaderMessageError(
      { key: 'reader.error.epubSecurityVerificationFailed' },
      'EPUB Content-Security-Policy meta lost during HTML reparse.',
    );
  }

  let baseCount = 0;
  let policyCount = 0;
  for (const element of reparsed.querySelectorAll('*')) {
    const tag = element.localName.toLowerCase();
    if (FORBIDDEN_EPUB_ELEMENTS.has(tag) || tag === 'link') {
      throw new ReaderMessageError(
        { key: 'reader.error.epubSecurityVerificationFailed' },
        `Unsafe element <${tag}> survived XHTML-to-HTML reparse.`,
      );
    }
    if (tag === 'base') {
      baseCount += 1;
      const href = getAttributeCaseInsensitive(element, 'href') ?? '';
      if (baseCount > 1 || !isSafeBaseReference(href, document)) {
        throw new ReaderMessageError(
          { key: 'reader.error.epubSecurityVerificationFailed' },
          'Unsafe <base> element survived XHTML-to-HTML reparse.',
        );
      }
    }
    if (tag === 'meta') {
      const httpEquiv = getAttributeCaseInsensitive(element, 'http-equiv');
      if (httpEquiv !== null) {
        if (
          element.parentElement === reparsed.head &&
          httpEquiv.toLowerCase() === 'content-security-policy' &&
          getAttributeCaseInsensitive(element, 'content') === EPUB_CONTENT_SECURITY_POLICY
        ) {
          policyCount += 1;
        } else {
          throw new ReaderMessageError(
            { key: 'reader.error.epubSecurityVerificationFailed' },
            'Unsafe <meta http-equiv> survived XHTML-to-HTML reparse.',
          );
        }
      }
      if (getAttributeCaseInsensitive(element, 'name')?.toLowerCase() === 'referrer') {
        throw new ReaderMessageError(
          { key: 'reader.error.epubSecurityVerificationFailed' },
          'Unsafe <meta name="referrer"> survived XHTML-to-HTML reparse.',
        );
      }
    }
    if (tag === 'style') {
      if (getAttributeCaseInsensitive(element, FONT_STYLE_ATTR) !== null) {
        throw new ReaderMessageError(
          { key: 'reader.error.epubSecurityVerificationFailed' },
          'Untrusted font style survived XHTML-to-HTML reparse.',
        );
      }
      const styleId = getAttributeCaseInsensitive(element, 'id') ?? '';
      const isThemeStyle = styleId.startsWith(EPUBJS_THEME_STYLE_PREFIX);
      const cssText = element.textContent ?? '';
      const checked = sanitizePlainOrTokenizedCss(
        cssText,
        document.baseURI,
        (reference) => defaultCssResourceResolver(reference, document.baseURI),
        !isThemeStyle,
      );
      if (!isThemeStyle && /@import/i.test(checked) && cssText !== checked) {
        throw new ReaderMessageError(
          { key: 'reader.error.epubSecurityVerificationFailed' },
          'Unsanitized CSS @import survived XHTML-to-HTML reparse.',
        );
      }
    }
    for (const attribute of element.attributes) {
      const name = attribute.name.toLowerCase();
      const localName = attribute.localName.toLowerCase();
      if (
        name === EXTERNAL_LINK_ATTR &&
        tag === 'a' &&
        parseExternalLinkUrl(attribute.value) === attribute.value
      ) {
        continue;
      }
      if (
        name.startsWith('data-turnleaf-') ||
        localName.startsWith('data-turnleaf-') ||
        name.startsWith('on') ||
        localName.startsWith('on') ||
        name === 'ping' ||
        localName === 'ping' ||
        name === 'srcdoc' ||
        localName === 'srcdoc' ||
        name === 'xml:base'
      ) {
        throw new ReaderMessageError(
          { key: 'reader.error.epubSecurityVerificationFailed' },
          `Unsafe attribute "${attribute.name}" survived XHTML-to-HTML reparse.`,
        );
      }
      if (
        name === 'srcset' ||
        localName === 'srcset' ||
        name === 'imagesrcset' ||
        localName === 'imagesrcset'
      ) {
        if (sanitizeSrcset(attribute.value, document.baseURI) !== attribute.value) {
          throw new ReaderMessageError(
            { key: 'reader.error.epubSecurityVerificationFailed' },
            'Unsafe srcset survived XHTML-to-HTML reparse.',
          );
        }
        continue;
      }
      if (name === 'style' || localName === 'style') {
        const checkedStyle = sanitizePlainOrTokenizedCss(
          attribute.value,
          document.baseURI,
          (reference) => defaultCssResourceResolver(reference, document.baseURI),
        );
        if (!checkedStyle) {
          throw new ReaderMessageError(
            { key: 'reader.error.epubSecurityVerificationFailed' },
            'Unsafe inline style survived XHTML-to-HTML reparse.',
          );
        }
        continue;
      }
      if (!RESOURCE_ATTRIBUTES.has(name) && !RESOURCE_ATTRIBUTES.has(localName)) continue;
      if (tag === 'base') continue;
      const isHref = name === 'href' || localName === 'href';
      const isSrc = name === 'src' || localName === 'src';
      const isMediaSource =
        isSrc &&
        (tag === 'audio' ||
          tag === 'video' ||
          (tag === 'source' &&
            ['audio', 'video'].includes(element.parentElement?.localName.toLowerCase() ?? '')));
      const kind: EpubReferenceKind =
        isHref && (tag === 'a' || tag === 'area') ? 'link' : isMediaSource ? 'media' : 'resource';
      if (!isSafeEpubReference(attribute.value, kind, document.baseURI)) {
        throw new ReaderMessageError(
          { key: 'reader.error.epubSecurityVerificationFailed' },
          `Unsafe resource reference "${attribute.name}" survived XHTML-to-HTML reparse.`,
        );
      }
    }
  }
  if (policyCount !== 1) {
    throw new ReaderMessageError(
      { key: 'reader.error.epubSecurityVerificationFailed' },
      'Duplicate or missing EPUB Content-Security-Policy meta after HTML reparse.',
    );
  }
}

export interface SanitizeEpubDocumentOptions {
  resolveAssetUrl?:
    ((reference: string, kind: 'resource' | 'media') => string | undefined) | undefined;
  fallbackLanguage?: string | null | undefined;
}

export async function sanitizeEpubDocument(
  document: Document,
  stylesheetCache: StylesheetCache = new Map(),
  resolveStylesheet?: StylesheetResolver | undefined,
  options?: SanitizeEpubDocumentOptions | undefined,
): Promise<void> {
  if (hasDocumentParserError(document)) {
    resetDocumentToEmptyShell(document);
    throw new ReaderMessageError(
      { key: 'reader.error.epubXmlParseFailed' },
      'EPUB document contains XML parser error.',
    );
  }
  sanitizeXmlToHtmlHazards(document);
  if (!document.documentElement) {
    resetDocumentToEmptyShell(document);
    throw new ReaderMessageError(
      { key: 'reader.error.epubXmlParseFailed' },
      'EPUB document root element is missing.',
    );
  }
  const rewriteAssetReference = (rawValue: string, kind: 'resource' | 'media'): string => {
    if (!options?.resolveAssetUrl) return rawValue;
    const trimmed = rawValue.trim();
    if (!trimmed || trimmed.startsWith('#') || /^[a-z][a-z\d+.-]*:/i.test(trimmed)) {
      return rawValue;
    }
    const replacement = options.resolveAssetUrl(trimmed, kind);
    if (!replacement) return rawValue;
    const fragmentIndex = trimmed.indexOf('#');
    const fragment = fragmentIndex >= 0 ? trimmed.slice(fragmentIndex) : '';
    const candidate =
      fragment && replacement.toLowerCase().startsWith('blob:') && !replacement.includes('#')
        ? `${replacement}${fragment}`
        : replacement;
    return isSafeEpubReference(candidate, kind, document.baseURI) ? candidate : rawValue;
  };
  const documentCssResourceResolver: CssResourceResolver = (reference) => {
    const safeDefault = defaultCssResourceResolver(reference, document.baseURI);
    if (!safeDefault || !options?.resolveAssetUrl) return safeDefault;
    if (safeDefault.startsWith('#') || /^[a-z][a-z\d+.-]*:/i.test(safeDefault)) {
      return safeDefault;
    }
    const rewritten = rewriteAssetReference(reference, 'resource');
    if (rewritten === reference) return safeDefault;
    return defaultCssResourceResolver(rewritten, document.baseURI) ?? safeDefault;
  };
  const effectiveResolver: StylesheetResolver =
    resolveStylesheet ??
    ((href, currentDocument, context) => {
      if (!isLocalContentUrl(href, currentDocument)) {
        return Promise.resolve(null);
      }
      const targetUrl = new URL(href, currentDocument.baseURI);
      if (context?.depth !== undefined || context?.budget !== undefined) {
        return resolveLocalStylesheet(
          targetUrl,
          new Set([targetUrl.href]),
          context.depth ?? 0,
          context.budget,
        );
      }
      return loadLocalStylesheet(targetUrl, stylesheetCache);
    });

  let seenSafeBase = false;
  let seenPolicy = false;
  document.querySelectorAll<HTMLElement>('*').forEach((element) => {
    if (!element.isConnected) return;
    const tag = element.localName.toLowerCase();
    if (FORBIDDEN_EPUB_ELEMENTS.has(tag)) {
      element.remove();
      return;
    }
    const normalizedLang = normalizeElementLanguageAttributes(element);
    if (tag === 'title') {
      const titleText = element.textContent ?? '';
      if (!titleText) {
        element.remove();
      } else if (element.localName !== 'title') {
        const ns = element.namespaceURI;
        const normalizedTitle = ns
          ? document.createElementNS(ns, 'title')
          : document.createElement('title');
        if (normalizedLang) {
          normalizedTitle.setAttribute('lang', normalizedLang);
        }
        normalizedTitle.textContent = titleText;
        element.replaceWith(normalizedTitle);
      } else if (
        element.childNodes.length !== 1 ||
        element.firstChild?.nodeType !== Node.TEXT_NODE
      ) {
        element.textContent = titleText;
      }
      return;
    }
    if (tag === 'base') {
      const href = getAttributeCaseInsensitive(element, 'href') ?? '';
      if (seenSafeBase || !isSafeBaseReference(href, document)) {
        element.remove();
      } else {
        seenSafeBase = true;
      }
      return;
    }
    if (tag === 'meta') {
      const httpEquiv = getAttributeCaseInsensitive(element, 'http-equiv');
      if (httpEquiv !== null) {
        if (
          !seenPolicy &&
          element.parentElement?.localName.toLowerCase() === 'head' &&
          httpEquiv.toLowerCase() === 'content-security-policy' &&
          getAttributeCaseInsensitive(element, 'content') === EPUB_CONTENT_SECURITY_POLICY
        ) {
          seenPolicy = true;
          return;
        }
        element.remove();
        return;
      }
      if (getAttributeCaseInsensitive(element, 'name')?.toLowerCase() === 'referrer') {
        element.remove();
        return;
      }
    }
    if (tag === 'link' && !isStylesheetLink(element)) {
      element.remove();
      return;
    }
    if (tag === 'style' && getAttributeCaseInsensitive(element, FONT_STYLE_ATTR) !== null) {
      element.remove();
      return;
    }

    let externalLinkUrl: string | null = null;
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      const localName = attribute.localName.toLowerCase();
      if (name === EXTERNAL_LINK_ATTR && tag === 'a') {
        // Re-sanitizing an already sanitized chapter keeps the validated external URL.
        externalLinkUrl ??= parseExternalLinkUrl(attribute.value);
        element.removeAttribute(attribute.name);
        continue;
      }
      if (
        name.startsWith('data-turnleaf-') ||
        localName.startsWith('data-turnleaf-') ||
        name.startsWith('on') ||
        localName.startsWith('on') ||
        name === 'ping' ||
        localName === 'ping' ||
        name === 'srcdoc' ||
        localName === 'srcdoc' ||
        name === 'xml:base'
      ) {
        element.removeAttribute(attribute.name);
        continue;
      }
      if (
        name === 'srcset' ||
        localName === 'srcset' ||
        name === 'imagesrcset' ||
        localName === 'imagesrcset'
      ) {
        const safeSrcset = sanitizeSrcset(
          attribute.value,
          document.baseURI,
          options?.resolveAssetUrl ? (url) => rewriteAssetReference(url, 'resource') : undefined,
        );
        if (!safeSrcset) element.removeAttribute(attribute.name);
        else if (safeSrcset !== attribute.value) element.setAttribute(attribute.name, safeSrcset);
        continue;
      }
      if (name === 'style' || localName === 'style') {
        const safeStyle = sanitizeCss(
          attribute.value,
          document.baseURI,
          documentCssResourceResolver,
        );
        if (!safeStyle) element.removeAttribute(attribute.name);
        else if (safeStyle !== attribute.value) element.setAttribute(attribute.name, safeStyle);
        continue;
      }
      if (!RESOURCE_ATTRIBUTES.has(name) && !RESOURCE_ATTRIBUTES.has(localName)) continue;
      const isHref = name === 'href' || localName === 'href';
      const isSrc = name === 'src' || localName === 'src';
      const isStylesheet = isHref && tag === 'link';
      const isMediaSource =
        isSrc &&
        (tag === 'audio' ||
          tag === 'video' ||
          (tag === 'source' &&
            ['audio', 'video'].includes(element.parentElement?.localName.toLowerCase() ?? '')));
      const kind =
        isHref && (tag === 'a' || tag === 'area')
          ? 'link'
          : isStylesheet
            ? 'stylesheet'
            : isMediaSource
              ? 'media'
              : 'resource';
      if (!isSafeEpubReference(attribute.value, kind, document.baseURI)) {
        if (kind === 'link' && tag === 'a' && isHref) {
          externalLinkUrl ??= parseExternalLinkUrl(attribute.value);
        }
        element.removeAttribute(attribute.name);
        if (isStylesheet) element.remove();
        continue;
      }
      if (
        options?.resolveAssetUrl &&
        (kind === 'resource' || kind === 'media') &&
        tag !== 'a' &&
        tag !== 'area' &&
        tag !== 'base' &&
        !isStylesheet &&
        (REWRITABLE_DOM_ASSET_ATTRIBUTES.has(name) ||
          REWRITABLE_DOM_ASSET_ATTRIBUTES.has(localName))
      ) {
        const rewritten = rewriteAssetReference(attribute.value, kind);
        if (rewritten !== attribute.value) attribute.value = rewritten;
      }
    }
    if (
      ['a', 'area'].includes(element.localName) &&
      !element.hasAttribute('href') &&
      !element.hasAttribute('xlink:href')
    ) {
      element.removeAttribute('target');
      element.removeAttribute('download');
      element.removeAttribute('rel');
      if ('onclick' in element) {
        (element as HTMLElement).onclick = null;
      }
      if (externalLinkUrl && tag === 'a') {
        element.setAttribute(EXTERNAL_LINK_ATTR, externalLinkUrl);
        element.setAttribute('role', 'link');
        if (!element.hasAttribute('tabindex')) element.setAttribute('tabindex', '0');
      }
    }
  });

  installEpubContentPolicy(document);

  const inlineStyles = [...document.querySelectorAll('*')].filter(
    (element): element is HTMLElement => element.localName.toLowerCase() === 'style',
  );
  const stylesheetsTask = sanitizeStylesheets(document, effectiveResolver);
  if (inlineStyles.length > 0) {
    await Promise.all(
      inlineStyles.map(async (style) => {
        const currentStyle = style.textContent ?? '';
        const styleId = getAttributeCaseInsensitive(style, 'id') ?? '';
        if (styleId.startsWith(EPUBJS_THEME_STYLE_PREFIX) && style.localName === 'style') {
          if (!currentStyle.trim()) {
            if (document.contentType !== 'text/html' && style.childNodes.length === 0) {
              style.textContent = ' ';
            }
            return;
          }
          let safeThemeStyle: string;
          try {
            safeThemeStyle = sanitizePlainOrTokenizedCss(
              currentStyle,
              document.baseURI,
              documentCssResourceResolver,
              false,
            );
          } catch (error) {
            if (!(error instanceof CssComplexityLimitError)) throw error;
            safeThemeStyle = '';
          }
          if (
            safeThemeStyle !== currentStyle ||
            style.childNodes.length !== 1 ||
            style.firstChild?.nodeType !== Node.TEXT_NODE
          ) {
            style.textContent =
              !safeThemeStyle.trim() && document.contentType !== 'text/html' ? ' ' : safeThemeStyle;
          }
          return;
        }
        let stylesheetText = currentStyle;
        if (
          currentStyle === '' &&
          document.contentType === 'text/html' &&
          style.localName === 'style'
        ) {
          try {
            const cssRules = (style as HTMLStyleElement).sheet?.cssRules;
            if (cssRules?.length) {
              stylesheetText = Array.from(cssRules, (rule) => rule.cssText).join('\n');
            }
          } catch {
            // An unreadable CSSOM stylesheet is dropped below rather than trusted.
          }
        }
        let safeStyle: string;
        try {
          safeStyle =
            (await sanitizeCssWithImports(
              stylesheetText,
              document.baseURI,
              (reference) => defaultCssResourceResolver(reference, document.baseURI),
              (safeTarget, nextDepth, nextBudget) =>
                effectiveResolver(safeTarget, document, {
                  depth: nextDepth,
                  budget: nextBudget,
                }),
            )) ?? '';
        } catch (error) {
          if (!(error instanceof CssComplexityLimitError)) throw error;
          safeStyle = '';
        }
        if (!safeStyle.trim()) {
          style.remove();
        } else if (style.localName !== 'style') {
          const ns = style.namespaceURI;
          const normalizedStyle = ns
            ? document.createElementNS(ns, 'style')
            : createEpubElement(document, 'style');
          const media = getAttributeCaseInsensitive(style, 'media');
          if (media) normalizedStyle.setAttribute('media', media);
          normalizedStyle.textContent = safeStyle;
          style.replaceWith(normalizedStyle);
        } else if (
          safeStyle !== currentStyle ||
          style.childNodes.length !== 1 ||
          style.firstChild?.nodeType !== Node.TEXT_NODE
        ) {
          style.textContent = safeStyle;
        }
      }),
    );
  }
  await stylesheetsTask;
  applyFallbackDocumentLanguage(document, options?.fallbackLanguage);
  syncDocumentWritingMode(document);
  installEpubContentPolicy(document);
  try {
    assertSafeHtmlReparse(document);
  } catch (error) {
    resetDocumentToEmptyShell(document);
    throw error;
  }
}

type AnySpineHookFn = (...hookArgs: unknown[]) => unknown;

function normalizeError(error: unknown, fallbackMessage: string): Error {
  if (error instanceof Error) return error;
  if (typeof error === 'string' && error.trim()) return new Error(error);
  return new Error(fallbackMessage);
}

function toAsyncSafeSpineHookFn(
  task: AnySpineHookFn,
  wrappedMap: WeakMap<AnySpineHookFn, AnySpineHookFn>,
): AnySpineHookFn {
  const existing = wrappedMap.get(task);
  if (existing) return existing;
  const wrapped: AnySpineHookFn = function (this: unknown, ...hookArgs: unknown[]): unknown {
    try {
      return task.apply(this, hookArgs);
    } catch (error) {
      return Promise.reject(error);
    }
  };
  wrappedMap.set(task, wrapped);
  wrappedMap.set(wrapped, wrapped);
  return wrapped;
}

function clearSpineSectionState(section: unknown): void {
  if (!section || typeof section !== 'object') return;
  const target = section as {
    unload?: (() => void) | undefined;
    document?: unknown;
    contents?: unknown;
    output?: unknown;
  };
  if (typeof target.unload === 'function') {
    try {
      target.unload();
    } catch {
      // Clear partial fields explicitly below if unload throws.
    }
  }
  target.document = undefined;
  target.contents = undefined;
  target.output = undefined;
}

interface SpineSanitizerRegistration {
  task: AnySpineHookFn;
  rawTask: AnySpineHookFn;
  beforeSerialize?: ((document: Document) => void) | undefined;
  sanitizedDocuments: WeakSet<Document>;
  isAborted?: (() => boolean) | undefined;
  onError?: ((error: Error) => void) | undefined;
}

interface SpineHookGuardState {
  originalRegister: NonNullable<EpubSpineContentHook['register']>;
  wrappedTasks: WeakMap<AnySpineHookFn, AnySpineHookFn>;
  sanitizers: Set<SpineSanitizerRegistration>;
  guardedSections: WeakSet<object>;
  guardedSpines: WeakSet<object>;
  guardedSerializeHooks: WeakSet<object>;
}

const spineHookGuards = new WeakMap<object, SpineHookGuardState>();

function assertSpineGuardReady(
  contentHook: EpubSpineContentHook,
  sanitizers: ReadonlySet<SpineSanitizerRegistration>,
): void {
  if (typeof contentHook.list !== 'function') {
    throw new Error('EPUB spine content hook list is unavailable.');
  }
  const registered = contentHook.list();
  if (!Array.isArray(registered)) {
    throw new Error('EPUB spine content hook list is invalid.');
  }
  for (const entry of sanitizers) {
    if (entry.isAborted?.()) {
      throw createAbortedSpineSanitizeError();
    }
    if (!registered.includes(entry.task)) {
      throw new Error('EPUB spine content sanitizer hook was removed before render.');
    }
  }
}

function assertSpineDocumentCompleted(
  sanitizers: ReadonlySet<SpineSanitizerRegistration>,
  doc: unknown,
  section?: unknown,
): void {
  for (const entry of sanitizers) {
    if (entry.isAborted?.()) {
      clearSpineSectionState(section);
      throw createAbortedSpineSanitizeError();
    }
    if (
      !doc ||
      typeof doc !== 'object' ||
      hasDocumentParserError(doc as Document) ||
      !entry.sanitizedDocuments.has(doc as Document)
    ) {
      clearSpineSectionState(section);
      throw new Error('EPUB chapter was not sanitized before serialization.');
    }
  }
}

function reportSpineGuardError(
  sanitizers: ReadonlySet<SpineSanitizerRegistration>,
  error: unknown,
  fallbackMessage: string,
): Error {
  if (isAbortedSpineSanitizeError(error)) {
    return error as Error;
  }
  const normalized = normalizeError(error, fallbackMessage);
  for (const entry of sanitizers) {
    entry.onError?.(normalized);
  }
  return normalized;
}

function guardSectionForSpineHook(
  section: unknown,
  contentHook: EpubSpineContentHook,
  guard: SpineHookGuardState,
): void {
  if (!section || typeof section !== 'object' || guard.guardedSections.has(section)) return;
  const target = section as SpineSection;
  if (typeof target.load !== 'function' && typeof target.render !== 'function') return;
  guard.guardedSections.add(section);

  if (typeof target.load === 'function') {
    const originalLoad = target.load;
    let inFlightLoad: Promise<unknown> | null = null;
    target.load = async function (
      this: SpineSection,
      request: (url: string) => Promise<Document>,
    ): Promise<unknown> {
      try {
        assertSpineGuardReady(contentHook, guard.sanitizers);
        let activeLoad = inFlightLoad;
        if (!activeLoad) {
          const pending = Promise.resolve().then(() => originalLoad.call(this, request));
          inFlightLoad = pending;
          activeLoad = pending;
          void pending.then(
            () => {
              if (inFlightLoad === pending) inFlightLoad = null;
            },
            () => {
              if (inFlightLoad === pending) inFlightLoad = null;
            },
          );
        }
        const loaded = await activeLoad;
        if (this.document !== undefined || 'hooks' in this) {
          assertSpineDocumentCompleted(guard.sanitizers, this.document, this);
          if (this.document?.documentElement && this.contents !== this.document.documentElement) {
            this.contents = this.document.documentElement;
            return this.contents;
          }
        }
        return loaded;
      } catch (error) {
        clearSpineSectionState(this);
        throw reportSpineGuardError(
          guard.sanitizers,
          error,
          'EPUB chapter was not sanitized before serialization.',
        );
      }
    };
  }

  if (typeof target.render === 'function') {
    target.render = async function (
      this: SpineSection,
      request?: (url: string) => Promise<Document>,
    ): Promise<string> {
      try {
        assertSpineGuardReady(contentHook, guard.sanitizers);
        const loadedContents = await this.load(request as (url: string) => Promise<Document>);
        assertSpineGuardReady(contentHook, guard.sanitizers);
        assertSpineDocumentCompleted(guard.sanitizers, this.document, this);
        if (this.document) {
          for (const entry of guard.sanitizers) {
            if (!entry.beforeSerialize) continue;
            entry.beforeSerialize(this.document);
            assertSpineGuardReady(contentHook, guard.sanitizers);
            assertSpineDocumentCompleted(guard.sanitizers, this.document, this);
            assertSafeHtmlReparse(this.document);
          }
        }
        const rootElement = this.document?.documentElement;
        const serializeTarget = rootElement ?? (loadedContents as Element | undefined);
        if (!serializeTarget || (rootElement && loadedContents && loadedContents !== rootElement)) {
          this.contents = rootElement;
        }
        if (!rootElement) {
          throw new Error('EPUB chapter was not sanitized before serialization.');
        }
        const serialized = new XMLSerializer().serializeToString(rootElement);
        this.output = serialized;
        assertSpineGuardReady(contentHook, guard.sanitizers);
        assertSpineDocumentCompleted(guard.sanitizers, this.document, this);
        if (typeof this.hooks?.serialize?.trigger === 'function') {
          await this.hooks.serialize.trigger(this.output, this);
        }
        assertSpineGuardReady(contentHook, guard.sanitizers);
        assertSpineDocumentCompleted(guard.sanitizers, this.document, this);
        return this.output ?? serialized;
      } catch (error) {
        clearSpineSectionState(this);
        throw reportSpineGuardError(
          guard.sanitizers,
          error,
          'EPUB chapter failed pre-serialization verification.',
        );
      }
    };
  }
}

function guardBookSpineSections(
  book: EpubBookLike,
  contentHook: EpubSpineContentHook,
  guard: SpineHookGuardState,
): void {
  const spine = book.spine;
  if (!spine || typeof spine !== 'object') return;
  if (Array.isArray(spine.spineItems)) {
    for (const section of spine.spineItems) {
      guardSectionForSpineHook(section, contentHook, guard);
    }
  }
  const serializeHook = spine.hooks?.serialize;
  if (
    serializeHook &&
    typeof serializeHook === 'object' &&
    typeof serializeHook.trigger === 'function' &&
    !guard.guardedSerializeHooks.has(serializeHook)
  ) {
    guard.guardedSerializeHooks.add(serializeHook);
    const originalSerializeTrigger = serializeHook.trigger;
    serializeHook.trigger = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
      const section = args[1] as SpineSection | undefined;
      try {
        assertSpineGuardReady(contentHook, guard.sanitizers);
        if (
          section &&
          typeof section === 'object' &&
          ('document' in section || 'hooks' in section)
        ) {
          assertSpineDocumentCompleted(guard.sanitizers, section.document, section);
        }
        const result = await originalSerializeTrigger.apply(this, args);
        assertSpineGuardReady(contentHook, guard.sanitizers);
        if (
          section &&
          typeof section === 'object' &&
          ('document' in section || 'hooks' in section)
        ) {
          assertSpineDocumentCompleted(guard.sanitizers, section.document, section);
        }
        return result;
      } catch (error) {
        clearSpineSectionState(section);
        throw reportSpineGuardError(
          guard.sanitizers,
          error,
          'EPUB spine serialize guard rejected unsanitized chapter.',
        );
      }
    };
  }
  if (!guard.guardedSpines.has(spine)) {
    guard.guardedSpines.add(spine);
    if (typeof spine.get === 'function') {
      const originalGet = spine.get;
      spine.get = function (this: unknown, target?: unknown): SpineSection | null | undefined {
        const section = originalGet.call(this, target);
        if (section) {
          guardSectionForSpineHook(section, contentHook, guard);
        }
        return section;
      };
    }
  }
}

export interface EpubSpineSanitizerOptions {
  beforeSerialize?: ((document: Document) => void) | undefined;
  isAborted?: (() => boolean) | undefined;
  onError?: ((error: Error) => void) | undefined;
  sanitizedDocuments?: WeakSet<Document> | undefined;
}

export interface InstalledEpubSpineSanitizer {
  contentHook: EpubSpineContentHook;
  hookTask: AnySpineHookFn;
}

export function registerEpubSpineSanitizer(
  book: EpubBookLike,
  stylesheetCache: StylesheetCache = new Map(),
  options?: EpubSpineSanitizerOptions | undefined,
): InstalledEpubSpineSanitizer {
  const toRegistrationError = (error: unknown, fallbackMessage: string): Error => {
    const normalized = normalizeError(error, fallbackMessage);
    options?.onError?.(normalized);
    return normalized;
  };

  if (!book || typeof book !== 'object' || !book.spine || typeof book.spine !== 'object') {
    throw toRegistrationError(null, 'EPUB spine content sanitizer hook is unavailable.');
  }
  const hooks = book.spine.hooks;
  const contentHook = hooks && typeof hooks === 'object' ? hooks.content : undefined;
  if (
    !contentHook ||
    typeof contentHook !== 'object' ||
    typeof contentHook.register !== 'function'
  ) {
    throw toRegistrationError(null, 'EPUB spine content sanitizer hook is unavailable.');
  }
  if (typeof contentHook.trigger !== 'function') {
    throw toRegistrationError(null, 'EPUB spine content trigger hook is invalid.');
  }
  if (typeof contentHook.list !== 'function') {
    throw toRegistrationError(null, 'EPUB spine content hook list is unavailable.');
  }

  let guard = spineHookGuards.get(contentHook);
  if (!guard) {
    const originalRegister = contentHook.register;
    const wrappedTasks = new WeakMap<AnySpineHookFn, AnySpineHookFn>();
    const sanitizers = new Set<SpineSanitizerRegistration>();
    try {
      const existingHooks = contentHook.list();
      if (!Array.isArray(existingHooks)) {
        throw new Error('EPUB spine content hook list is invalid.');
      }
      for (let index = 0; index < existingHooks.length; index += 1) {
        const entry = existingHooks[index];
        if (typeof entry === 'function') {
          existingHooks[index] = toAsyncSafeSpineHookFn(entry as AnySpineHookFn, wrappedTasks);
        }
      }
    } catch (error) {
      throw toRegistrationError(error, 'EPUB spine content sanitizer hook registration failed.');
    }

    const createdGuard: SpineHookGuardState = {
      originalRegister,
      wrappedTasks,
      sanitizers,
      guardedSections: new WeakSet<object>(),
      guardedSpines: new WeakSet<object>(),
      guardedSerializeHooks: new WeakSet<object>(),
    };
    guard = createdGuard;
    spineHookGuards.set(contentHook, createdGuard);

    contentHook.register = function (this: unknown, ...entries: unknown[]): void {
      const wrappedEntries = entries.map((entry) => {
        if (typeof entry === 'function') {
          return toAsyncSafeSpineHookFn(entry as AnySpineHookFn, wrappedTasks);
        }
        if (Array.isArray(entry)) {
          return entry.map((nested) =>
            typeof nested === 'function'
              ? toAsyncSafeSpineHookFn(nested as AnySpineHookFn, wrappedTasks)
              : nested,
          );
        }
        return entry;
      });
      (originalRegister as (...registerArgs: unknown[]) => void).apply(this, wrappedEntries);
    } as EpubSpineContentHook['register'];

    if (typeof contentHook.deregister === 'function') {
      const originalDeregister = contentHook.deregister;
      contentHook.deregister = function (this: unknown, fn: AnySpineHookFn): void {
        for (const entry of sanitizers) {
          if (fn === entry.rawTask || fn === entry.task) return;
        }
        originalDeregister.call(this, wrappedTasks.get(fn) ?? fn);
      };
    }

    const originalTrigger = contentHook.trigger;
    contentHook.trigger = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
      const section = args[1];
      if (section && typeof section === 'object') {
        guardSectionForSpineHook(section, contentHook, createdGuard);
      }
      try {
        assertSpineGuardReady(contentHook, sanitizers);
        const result = await originalTrigger.apply(this, args);
        const doc = args[0];
        if (doc && typeof doc === 'object') {
          assertSpineDocumentCompleted(sanitizers, doc, section);
          if (
            section &&
            typeof section === 'object' &&
            (doc as Document).documentElement &&
            (section as SpineSection).contents !== undefined &&
            (section as SpineSection).contents !== (doc as Document).documentElement
          ) {
            (section as SpineSection).contents = (doc as Document).documentElement;
          }
        }
        return result;
      } catch (error) {
        clearSpineSectionState(section);
        throw reportSpineGuardError(sanitizers, error, 'EPUB spine content sanitizer failed.');
      }
    };
  }

  const sanitizedDocuments = options?.sanitizedDocuments ?? new WeakSet<Document>();

  const sanitizeSpineContent = async (document: Document, section: SpineSection): Promise<void> => {
    if (options?.isAborted?.()) {
      clearSpineSectionState(section);
      throw createAbortedSpineSanitizeError();
    }
    const resources = book.resources;
    const manifestAssets = buildManifestAssetLookup(resources, resources?.settings?.resolver);
    const sectionPath = section?.url ?? section?.href;
    const archiveSectionUrl = sectionPath ? resolveArchiveUrl(sectionPath, '/') : null;
    try {
      stripReservedEpubStyleIds(document);
      await sanitizeEpubDocument(
        document,
        stylesheetCache,
        async (href, currentDocument, context) => {
          if (options?.isAborted?.()) {
            throw createAbortedSpineSanitizeError();
          }
          const isNestedImport = context?.depth !== undefined || context?.budget !== undefined;
          if (href.toLowerCase().startsWith('blob:')) {
            if (!isSameOriginBlobUrl(href, currentDocument.baseURI)) return null;
            const blobUrl = new URL(href);
            return isNestedImport
              ? resolveLocalStylesheet(
                  blobUrl,
                  new Set([blobUrl.href]),
                  context.depth ?? 0,
                  context.budget,
                )
              : loadLocalStylesheet(blobUrl, stylesheetCache);
          }
          if (book.archive?.getText && archiveSectionUrl) {
            const stylesheetUrl = resolveArchiveUrl(href, archiveSectionUrl.pathname);
            if (!stylesheetUrl) return null;
            return isNestedImport
              ? resolveArchivedStylesheet(
                  book.archive,
                  stylesheetUrl.pathname,
                  archiveDirectoryOf(archiveSectionUrl.pathname),
                  new Set([stylesheetUrl.pathname]),
                  context.depth ?? 0,
                  {
                    baseURI: currentDocument.baseURI,
                    lookupAssetUrl: manifestAssets?.lookup,
                    assetUrlCacheKey: manifestAssets?.cacheKey,
                    isAborted: options?.isAborted,
                  },
                  context.budget,
                )
              : loadArchivedStylesheet(
                  book.archive,
                  stylesheetUrl.pathname,
                  archiveDirectoryOf(archiveSectionUrl.pathname),
                  stylesheetCache,
                  {
                    baseURI: currentDocument.baseURI,
                    lookupAssetUrl: manifestAssets?.lookup,
                    assetUrlCacheKey: manifestAssets?.cacheKey,
                    isAborted: options?.isAborted,
                  },
                );
          }
          if (book.archived) {
            return null;
          }
          if (isLocalContentUrl(href, currentDocument)) {
            const localUrl = new URL(href, currentDocument.baseURI);
            return isNestedImport
              ? resolveLocalStylesheet(
                  localUrl,
                  new Set([localUrl.href]),
                  context.depth ?? 0,
                  context.budget,
                )
              : loadLocalStylesheet(localUrl, stylesheetCache);
          }
          return null;
        },
        {
          fallbackLanguage: resolveBookPrimaryLanguage(book),
          ...(manifestAssets && archiveSectionUrl
            ? {
                resolveAssetUrl: (reference: string) => {
                  const assetUrl = resolveArchiveUrl(reference, archiveSectionUrl.pathname);
                  return assetUrl ? manifestAssets.lookup(assetUrl.pathname) : undefined;
                },
              }
            : {}),
        },
      );
    } catch (error) {
      clearSpineSectionState(section);
      throw error;
    }
    if (options?.isAborted?.()) {
      clearSpineSectionState(section);
      throw createAbortedSpineSanitizeError();
    }
    if (section && typeof section === 'object' && document.documentElement) {
      section.contents = document.documentElement;
    }
    sanitizedDocuments.add(document);
  };

  const wrappedSanitize = toAsyncSafeSpineHookFn(
    sanitizeSpineContent as AnySpineHookFn,
    guard.wrappedTasks,
  );

  try {
    const existingList = contentHook.list();
    if (!Array.isArray(existingList)) {
      throw new Error('EPUB spine content hook list is invalid.');
    }
    guard.originalRegister.call(
      contentHook,
      wrappedSanitize as (document: Document, section: SpineSection) => Promise<void>,
    );
    const registered = contentHook.list();
    if (!Array.isArray(registered) || !registered.includes(wrappedSanitize)) {
      throw new Error('EPUB spine content sanitizer hook failed to register.');
    }
  } catch (error) {
    throw toRegistrationError(error, 'EPUB spine content sanitizer hook registration failed.');
  }

  guard.sanitizers.add({
    task: wrappedSanitize,
    rawTask: sanitizeSpineContent as AnySpineHookFn,
    beforeSerialize: options?.beforeSerialize,
    sanitizedDocuments,
    isAborted: options?.isAborted,
    onError: options?.onError,
  });

  const activeGuard = guard;
  guardBookSpineSections(book, contentHook, activeGuard);
  void book.loaded?.spine?.then(
    () => {
      guardBookSpineSections(book, contentHook, activeGuard);
    },
    () => {},
  );

  return { contentHook, hookTask: wrappedSanitize };
}

const interceptedBookProperties = new WeakMap<object, Map<string, (value: unknown) => void>>();

function interceptBookProperty(
  book: object,
  property: 'archive' | 'resources' | 'spine',
  onAssign: (value: unknown) => void,
): boolean {
  let handlers = interceptedBookProperties.get(book);
  if (handlers?.has(property)) {
    handlers.set(property, onAssign);
    onAssign((book as Record<string, unknown>)[property]);
    return true;
  }
  if (!handlers) {
    handlers = new Map();
    interceptedBookProperties.set(book, handlers);
  }
  handlers.set(property, onAssign);
  let currentValue = (book as Record<string, unknown>)[property];
  if (currentValue !== undefined) onAssign(currentValue);
  try {
    Object.defineProperty(book, property, {
      configurable: true,
      enumerable: true,
      get: () => currentValue,
      set: (nextValue: unknown) => {
        currentValue = nextValue;
        handlers?.get(property)?.(nextValue);
      },
    });
    return true;
  } catch {
    return false;
  }
}

export function syncDocumentFontStyles(
  document: Document,
  cssText: string,
): HTMLStyleElement | null {
  if (!cssText) {
    document.querySelectorAll(`style[${FONT_STYLE_ATTR}]`).forEach((node) => node.remove());
    return null;
  }
  let style = document.querySelector<HTMLStyleElement>(`style[${FONT_STYLE_ATTR}]`);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute(FONT_STYLE_ATTR, '');
    const head = document.head ?? document.querySelector('head') ?? document.documentElement;
    head?.append(style);
  }
  if (style.textContent !== cssText) {
    style.textContent = cssText;
  }
  return style;
}

function setWritableRenditionLocation(
  rendition: Rendition | null | undefined,
  location: Location | undefined,
): void {
  if (!rendition) return;
  const descriptor = Object.getOwnPropertyDescriptor(rendition, 'location');
  if (descriptor && !descriptor.writable && typeof descriptor.set !== 'function') {
    return;
  }
  try {
    (rendition as { location?: Location | undefined }).location = location;
  } catch {
    // Ignore getter-only rendition.location properties on custom renditions.
  }
}

async function awaitDocumentFonts(
  document: Document,
  fontFamily: Appearance['fontFamily'],
  fontSize: number,
  timeoutMs?: number,
): Promise<void> {
  const familyName = getReaderFontFamilyName(fontFamily);
  if (!familyName) return;
  const fontSet = (
    document as Document & {
      fonts?: { load?: (font: string) => Promise<unknown> };
    }
  ).fonts;
  if (typeof fontSet?.load !== 'function') return;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  try {
    const loadPromise = Promise.resolve(fontSet.load(`${fontSize}px "${familyName}"`));
    if (timeoutMs !== undefined) {
      loadPromise.catch(() => {});
      await Promise.race([
        loadPromise,
        new Promise<void>((resolve) => {
          timerId = setTimeout(resolve, Math.max(0, timeoutMs));
        }),
      ]);
    } else {
      await loadPromise;
    }
  } catch {
    // Fall back to system font metrics when browser font decoding rejects.
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

interface ActiveChapterSearchState {
  query: string;
  sectionIndex: number;
  section: SpineSection;
  document: Document;
  index: ChapterSearchMatchIndex;
  mutated: boolean;
  drainMutations: (() => void) | null;
  cleanup: (() => void) | null;
}

function shouldInvalidateChapterSearchFromMutations(
  doc: Document,
  records: readonly MutationRecord[],
  syncingColumnLinksDepth: number,
): boolean {
  for (const record of records) {
    if (record.type === 'attributes') {
      const attr = record.attributeName?.toLowerCase() ?? '';
      if (attr === SAVED_TABINDEX_ATTR) continue;
      if (
        attr === 'tabindex' &&
        syncingColumnLinksDepth > 0 &&
        !documentStylesMentionTabIndex(doc)
      ) {
        continue;
      }
      if (attr === 'class' || attr === 'hidden') {
        return true;
      }
      continue;
    }
    if (record.type === 'characterData') {
      const parentTag = record.target.parentElement?.localName?.toLowerCase() ?? '';
      if (parentTag !== 'style' && parentTag !== 'script' && parentTag !== 'title') {
        return true;
      }
      continue;
    }
    if (record.type === 'childList') {
      const targetTag = (record.target as Element | null)?.localName?.toLowerCase() ?? '';
      if (targetTag !== 'head' && targetTag !== 'style' && targetTag !== 'script') {
        return true;
      }
    }
  }
  return false;
}

export class ReaderSession {
  private readonly book;
  private readonly stylesheetCache: StylesheetCache = new Map();
  private readonly createdBlobUrls = new Set<string>();
  private readonly authorStyleMedia = new WeakMap<Element, string | null>();
  private readonly authorInlineStyles = new WeakMap<Element, string>();
  private readonly sanitizedDocuments = new WeakSet<Document>();
  private readonly instrumentedManagers = new WeakSet<object>();
  private readonly instrumentedLayouts = new WeakSet<object>();
  private readonly instrumentedViews = new WeakSet<object>();
  private readonly viewLiveness = new WeakMap<object, () => boolean>();
  private readonly instrumentedContents = new WeakSet<object>();
  private readonly patchedSpineHooks = new WeakMap<object, AnySpineHookFn>();
  private readonly patchedSections = new WeakSet<object>();
  private installedSpineContentHook: EpubSpineContentHook | null = null;
  private installedSpineHookTask: AnySpineHookFn | null = null;
  private spineSanitizerError: Error | null = null;
  private renditionSpineHooks: AnySpineHookFn[] = [];
  private rejectSpineSanitizerFailed: ((error: Error) => void) | null = null;
  private readonly spineSanitizerFailedPromise: Promise<never>;
  private rejectBookOpen: ((error: Error) => void) | null = null;
  private readonly bookOpenFailed = new Promise<never>((_, reject) => {
    this.rejectBookOpen = reject;
  });
  private readonly handleBookOpenFailed = (cause: unknown): void => {
    this.rejectBookOpen?.(normalizeError(cause, 'This EPUB could not be opened.'));
  };
  private destroyed = false;
  private bookDestroyed = false;
  private resolveDestroyed: (() => void) | null = null;
  private readonly destroyedPromise = new Promise<void>((resolve) => {
    this.resolveDestroyed = resolve;
  });
  private readonly contentReadiness = new WeakMap<Contents, ContentReadiness>();
  private readonly expandedManagers = new WeakSet<object>();
  private readonly patchedRenditionQueues = new WeakSet<object>();
  private readonly pendingViewWaits = new Set<() => void>();
  private enqueuingAwaitedDisplay = false;
  private currentDisplayOwnedBySession: boolean | null = null;
  private readonly pendingPreReflowCaptures = new Set<() => void>();
  private readonly activeReflowTokens = new Set<symbol>();
  private resizeRevision = 0;
  private activeTargetOperations = 0;
  private activeTurn: {
    abortedSection: { href: string; index?: number | undefined } | null;
  } | null = null;
  private pendingPreviousRetry: {
    generation: number;
    href: string;
    index?: number | undefined;
  } | null = null;
  private initialDisplayTarget: string | null = null;
  private rendition: Rendition | null = null;
  private relocated: ((location: Location) => void) | null = null;
  private contentClick: ((event: MouseEvent, contents: Contents) => void) | null = null;
  private contentTouchStart: ((event: TouchEvent, contents: Contents) => void) | null = null;
  private contentTouchMove: ((event: TouchEvent, contents: Contents) => void) | null = null;
  private contentTouchEnd: ((event: TouchEvent, contents: Contents) => void) | null = null;
  private contentMouseDown: ((event: MouseEvent, contents: Contents) => void) | null = null;
  private contentMouseMove: ((event: MouseEvent, contents: Contents) => void) | null = null;
  private contentMouseUp: ((event: MouseEvent, contents: Contents) => void) | null = null;
  private keyboardNavigation: ((event: KeyboardEvent) => void) | null = null;
  private contentFocusChange: (() => void) | null = null;
  private readonly keydownDocuments = new Set<Document>();
  private touchGesture: {
    identifier: number | null;
    startX: number;
    startY: number;
    maxTravel: number;
    startWallTime: number;
    startEventTime: number | null;
    aborted: boolean;
    dragging?: boolean;
  } | null = null;
  private onSwipeDrag: ((drag: ReaderSwipeDrag) => boolean) | null = null;
  private mouseGesture: {
    startX: number;
    startY: number;
    maxTravel: number;
    aborted: boolean;
  } | null = null;
  private selectionActive = false;
  private suppressClickUntil = 0;
  private cancelMouseClickUntil = 0;
  private readonly suppressedClicks = new WeakSet<object>();
  private current: Location | null = null;
  private applyRelocation: ((location: Location, allowReflow?: boolean) => void) | null = null;
  private spine: {
    sections: SpineSection[];
    linearSections: SpineSection[];
    indexes: Map<string, number>;
    linearIndexes: Map<string, number>;
    linearSectionOrder: Map<SpineSection, number>;
    sectionPositions: Map<SpineSection, number>;
    hrefs: Map<string, string>;
    spineHrefs: string[];
  } | null = null;
  private tocAnchorsCache: {
    source: readonly EpubTocItem[] | undefined;
    bySection: Map<string, string[]>;
  } | null = null;
  private locationGeneration = 0;
  private lastRestoreGeneration = 0;
  private activeNavigationGeneration: number | null = null;
  private synchronousNavigationDepth = 0;
  private fontGeneration = 0;
  private readonly pendingNavigations: PendingNavigationOperation[] = [];
  private readonly displayingGenerations = new WeakMap<object, number>();
  private lastDisplayRequestId = 0;
  private lastDisplayAborted = false;
  private nextReportId = 0;
  private readonly pendingReports: PendingReportEntry[] = [];
  private initialRestoreReportedCfi: string | null = null;
  private initialRestoreFallback: ReaderInitialRestoreFallback | null = null;
  private initialRestoreFallbackUsed = false;
  private initialRestoreFallbackRestored = false;
  private suppressUserReportBindingCount = 0;
  private nextLinkOperationId = 0;
  private pendingLinkOperation: PendingLinkOperation | null = null;
  private inResizeExecution = false;
  private readonly handledLinkEvents = new WeakSet<Event>();
  private activeJump: {
    generation: number;
    resizeRevision: number;
    targetHref: string | null;
    returnTarget: ReaderLinkReturnTarget | null;
    suppressIntermediate: boolean;
  } | null = null;
  private pendingJumpOperation: {
    generation: number;
    resizeRevision: number;
    origin: 'jump' | 'restore';
    returnTarget: ReaderLinkReturnTarget | null;
    expectedHref: string | null;
    expectedPageIndex: number;
    expectedCfi: string | null;
  } | null = null;
  private settledJumpLocation: {
    generation: number;
    resizeRevision: number;
    cfi: string;
  } | null = null;
  private readonly paletteCache = new Map<string, ResolvedReaderPalette>();
  private themeCss = '';
  private reflowPending = false;
  private reflowAnchorCfi: string | null = null;
  private appearance: Appearance | null = null;
  private appliedLayoutState: AppliedLayoutState | null = null;
  private highlightStyleKey: string | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private viewportSize: { width: number; height: number } | null = null;
  private appliedStageSize: { width: number; height: number } | null = null;
  private appliedStageAxis: ReaderAxis = 'horizontal';
  private appliedStageColumns: ReaderColumns = defaultAppearance.columns;
  private pendingManagerResize: { width?: number | undefined; height?: number | undefined } | null =
    null;
  private renditionStarted = false;
  private pendingLayoutSync = false;
  private handlingResizedEvent = false;
  private pendingStageRecoveryPromise: Promise<void> | null = null;
  private viewportTarget: HTMLElement | null = null;
  private tapBoundsTarget: HTMLElement | null = null;
  private viewportClick: ((event: MouseEvent) => void) | null = null;
  private epubContainer: HTMLElement | null = null;
  private lockedScrollLeft = 0;
  private lockedScrollTop = 0;
  private userScrolledSinceRelocation = false;
  private flowSwapGeneration = 0;
  private pendingFlowSwapCfi: string | null = null;
  private pendingScrollReportCleanup: (() => void) | null = null;
  private contentSelectionHook: ((contents: Contents) => void) | null = null;
  private contentKeyboardHook: ((contents: Contents) => void) | null = null;
  private displayOperationCount = 0;
  private syncingColumnLinksDepth = 0;
  private aligningFocusTarget: Element | null = null;
  private startedListener: (() => void) | null = null;
  private renderedListener:
    ((section?: { href?: string; index?: number }, view?: EpubHighlightView) => void) | null = null;
  private displayedListener:
    ((section?: { href?: string; index?: number }, view?: EpubHighlightView) => void) | null = null;
  private removedListener: ((section?: unknown, view?: EpubHighlightView) => void) | null = null;
  private resizedListener: ((size?: { width?: number; height?: number }) => void) | null = null;
  private unloadedHookRegistered = false;
  private layoutGeneration = 0;
  private readonly trackedContents = new Set<Contents>();
  private readonly wrappedDestroyContents = new WeakSet<Contents>();
  private readonly hardeningContents = new Set<Contents>();
  private readonly contentCleanups = new Map<Contents, Array<() => void>>();
  private readonly sectionTextNodeCache = new Map<Document, CachedSectionTextNodes>();
  private readonly patchedManagers = new WeakSet<object>();
  private readonly patchedLayouts = new WeakSet<object>();
  private readonly patchedMappings = new WeakSet<object>();
  private readonly patchedContents = new WeakSet<Contents>();
  private readonly patchedRenditions = new WeakSet<object>();
  private readonly contentLinkStates = new Map<Contents, ContentLinkState>();
  private highlightsBySection = new Map<number, string[]>();
  private unscopedHighlightCfis: string[] = [];
  private searchHighlight: { cfi: string; sectionIndex: number } | null = null;
  /**
   * The search hit the reader last landed on, kept until the reader moves away from it.
   * Reflows (late font decode, viewport changes when the search dock or chrome toggles)
   * re-anchor to this hit instead of the page-start CFI, so the hit stays on screen.
   */
  private searchAnchorCfi: string | null = null;
  private activeChapterSearch: ActiveChapterSearchState | null = null;
  private activeSearchAbort: AbortController | null = null;
  private spineTaskChain: Promise<void> = Promise.resolve();
  private appliedThemeKey: string | null = null;

  private readonly activeViews = new Map<EpubHighlightView, ActiveHighlightViewState>();
  private readonly resizingViews = new Set<EpubHighlightView>();
  private readonly pendingSelectionCancels = new Set<() => void>();
  private readonly unloadedContents = new WeakSet<Contents>();
  private readonly contentsFrames = new WeakMap<Contents, Node>();
  private readonly savedLightInlineStyles = new Map<Document, Map<Element, string | null>>();
  private readonly lightSurfaceStates = new Map<Document, LightPublisherSurfaceState>();
  private readonly excludedPublisherFontCssCache = new Map<
    Document,
    ExcludedPublisherFontCacheEntry
  >();
  private readonly excludedPublisherFontDomVersions = new WeakMap<Document, number>();
  private readonly excludedPublisherFontElements = new WeakMap<Document, Set<Element>>();
  private readonly excludedPublisherFontObservers = new Map<Document, MutationObserver>();
  private readonly excludedPublisherFontDocs = new Set<Document>();
  private readonly pendingExcludedFontLinks = new WeakSet<Element>();
  private internalLightSurfaceWriteDepth = 0;
  private pointerGesture: { startX: number; startY: number; moved: boolean } | null = null;
  private lastContentScrollAt = 0;
  private illustrationGeneration = 0;
  private footnoteGeneration = 0;
  private nextFootnotePopoverId = 0;
  private readonly handledIllustrationEvents = new WeakSet<Event>();
  private onIllustration:
    ((illustration: ReaderIllustration, opener: FocusableTarget | null) => void) | null = null;
  private onFootnotePopover:
    ((popover: ReaderFootnotePopover | null, opener: FocusableTarget | null) => void) | null = null;
  private onExternalLink: ((url: string, opener: HTMLElement) => void) | null = null;

  private onLocation:
    | ((
        location: ReaderLocation,
        origin: ReaderLocationOrigin,
        returnTarget?: ReaderLinkReturnTarget,
      ) => void)
    | null = null;
  private onSelection: ((selection: ReaderSelection | null) => void) | undefined = undefined;

  private isScrolledFlow(): boolean {
    return this.appearance?.flow === 'scrolled';
  }

  private readonly handleContainerScroll = (): void => {
    const container = this.epubContainer;
    if (!container) return;
    if (this.isScrolledFlow()) {
      this.lockedScrollLeft = container.scrollLeft;
      this.lockedScrollTop = container.scrollTop;
      if (!this.isProgrammaticScrollAllowed()) {
        this.userScrolledSinceRelocation = true;
        this.footnoteGeneration += 1;
        this.onFootnotePopover?.(null, null);
      }
      return;
    }
    if (this.isProgrammaticScrollAllowed()) {
      this.lockedScrollLeft = container.scrollLeft;
      this.lockedScrollTop = container.scrollTop;
      return;
    }
    this.restoreLockedScrollLeft(container);
  };

  constructor(
    private readonly bookUrl: string | ArrayBuffer,
    private readonly title = 'Book content',
  ) {
    this.spineSanitizerFailedPromise = new Promise<never>((_, reject) => {
      this.rejectSpineSanitizerFailed = reject;
    });
    this.spineSanitizerFailedPromise.catch(() => {});

    this.bookOpenFailed.catch(() => {});
    this.book = ePub(bookUrl);
    this.book.on?.('openFailed', this.handleBookOpenFailed);
    const book = this.book as unknown as EpubBookLike & object;
    interceptBookProperty(book, 'archive', (archive) => {
      this.installArchiveUrlTracker(archive);
    });
    interceptBookProperty(book, 'resources', (resources) => {
      this.installResourceCssSanitizer(resources);
    });
    void book.loaded?.resources?.then(
      (loadedResources) => {
        this.installResourceCssSanitizer(loadedResources ?? book.resources);
      },
      () => {},
    );
    const bookWithReplacements = book as {
      replacements?: () => Promise<unknown>;
      resources?: EpubResourcesLike;
    };
    if (typeof bookWithReplacements.replacements === 'function') {
      bookWithReplacements.replacements = async () => {
        if (this.destroyed || this.spineSanitizerError || !bookWithReplacements.resources) {
          return [];
        }
        if (typeof bookWithReplacements.resources.replacements === 'function') {
          await bookWithReplacements.resources.replacements();
        }
        if (
          this.destroyed ||
          this.spineSanitizerError ||
          typeof bookWithReplacements.resources?.replaceCss !== 'function'
        ) {
          return [];
        }
        return bookWithReplacements.resources.replaceCss();
      };
    }

    this.installSpineSanitizer(book);
    interceptBookProperty(book, 'spine', () => {
      if (this.destroyed) return;
      this.installSpineSanitizer(book);
    });
    void book.loaded?.spine?.then(
      () => {
        if (this.destroyed) return;
        this.installSpineSanitizer(book);
      },
      () => {},
    );
  }

  private recordSpineSanitizerFailure(error: unknown, abortImmediately: boolean): Error {
    const normalized = normalizeError(
      error,
      'EPUB spine content sanitizer hook could not be installed.',
    );
    this.spineSanitizerError ??= normalized;
    this.rejectSpineSanitizerFailed?.(this.spineSanitizerError);
    (
      this.rendition as unknown as { starting?: { resolve?: () => void } } | null
    )?.starting?.resolve?.();
    if (abortImmediately) {
      this.destroy();
    }
    return this.spineSanitizerError;
  }

  private installSpineSanitizerOnBookTarget(
    targetBook: EpubBookLike,
  ): InstalledEpubSpineSanitizer | null {
    const contentHook = targetBook.spine?.hooks?.content;
    if (contentHook && typeof contentHook === 'object') {
      const existingTask = this.patchedSpineHooks.get(contentHook);
      if (existingTask) {
        if (
          typeof contentHook.register !== 'function' ||
          typeof contentHook.trigger !== 'function' ||
          typeof contentHook.list !== 'function'
        ) {
          this.recordSpineSanitizerFailure(
            new Error('EPUB spine content sanitizer hook is unavailable.'),
            true,
          );
          return null;
        }
        try {
          const registered = contentHook.list();
          if (!Array.isArray(registered) || !registered.includes(existingTask)) {
            this.recordSpineSanitizerFailure(
              new Error('EPUB spine content sanitizer hook was cleared before render.'),
              true,
            );
            return null;
          }
        } catch (error) {
          this.recordSpineSanitizerFailure(error, true);
          return null;
        }
        return { contentHook, hookTask: existingTask };
      }
    }

    try {
      const installed = registerEpubSpineSanitizer(targetBook, this.stylesheetCache, {
        beforeSerialize: (document) => {
          if (this.themeCss) {
            this.applyThemeCssToDocument(document, this.themeCssForDocument(document));
          }
        },
        isAborted: () => this.destroyed,
        sanitizedDocuments: this.sanitizedDocuments,
        onError: (error) => {
          this.recordSpineSanitizerFailure(error, false);
        },
      });
      this.patchedSpineHooks.set(installed.contentHook, installed.hookTask);
      return installed;
    } catch (error) {
      this.recordSpineSanitizerFailure(error, true);
      return null;
    }
  }

  private installSpineSanitizer(book: EpubBookLike): void {
    const installed = this.installSpineSanitizerOnBookTarget(book);
    if (!installed) return;
    this.installedSpineContentHook = installed.contentHook;
    this.installedSpineHookTask = installed.hookTask;
  }

  private guardSpineSections(book: EpubBookLike, explicitSections?: SpineSection[]): void {
    const sections: SpineSection[] = explicitSections
      ? [...explicitSections]
      : Array.isArray(book.spine?.spineItems)
        ? [...book.spine.spineItems]
        : this.spine
          ? [...this.spine.sections]
          : [];

    for (const section of sections) {
      if (!section || typeof section !== 'object') continue;
      if ('hooks' in section) {
        const sectionHook = section.hooks?.content;
        if (
          !sectionHook ||
          typeof sectionHook !== 'object' ||
          typeof sectionHook.register !== 'function' ||
          typeof sectionHook.trigger !== 'function' ||
          typeof sectionHook.list !== 'function'
        ) {
          throw this.recordSpineSanitizerFailure(
            new Error('EPUB section content sanitizer hook is unavailable.'),
            false,
          );
        }
        if (sectionHook !== this.installedSpineContentHook) {
          const sectionInstalled = this.installSpineSanitizerOnBookTarget({
            get archived() {
              return book.archived;
            },
            get archive() {
              return book.archive;
            },
            get packaging() {
              return book.packaging;
            },
            get package() {
              return book.package;
            },
            get resources() {
              return book.resources;
            },
            spine: { hooks: section.hooks, spineItems: [section] },
          });
          if (!sectionInstalled) {
            throw (
              this.spineSanitizerError ??
              new Error('EPUB section content sanitizer hook could not be installed.')
            );
          }
        }
      }

      if (
        typeof section.load === 'function' &&
        ('hooks' in section || 'render' in section) &&
        !this.patchedSections.has(section)
      ) {
        this.patchedSections.add(section);
        const originalLoad = section.load;
        section.load = async (request) => {
          if (this.spineSanitizerError) {
            clearSpineSectionState(section);
            throw this.spineSanitizerError;
          }
          if (this.destroyed) {
            clearSpineSectionState(section);
            throw createAbortedSpineSanitizeError();
          }
          this.assertSpineSanitizerReady();
          let loaded: unknown;
          try {
            loaded = await originalLoad.call(section, request);
          } catch (error) {
            clearSpineSectionState(section);
            throw error;
          }
          if (this.spineSanitizerError) {
            clearSpineSectionState(section);
            throw this.spineSanitizerError;
          }
          if (this.destroyed) {
            clearSpineSectionState(section);
            throw createAbortedSpineSanitizeError();
          }
          const sectionDoc = section.document;
          if (
            (sectionDoc !== undefined || 'hooks' in section) &&
            (!sectionDoc ||
              hasDocumentParserError(sectionDoc) ||
              !this.sanitizedDocuments.has(sectionDoc))
          ) {
            clearSpineSectionState(section);
            throw this.recordSpineSanitizerFailure(
              new Error('EPUB chapter was not sanitized before serialization.'),
              false,
            );
          }
          return loaded;
        };

        if (typeof section.render === 'function') {
          const originalRender = section.render;
          section.render = async (request) => {
            if (this.spineSanitizerError) {
              clearSpineSectionState(section);
              throw this.spineSanitizerError;
            }
            if (this.destroyed) {
              clearSpineSectionState(section);
              throw createAbortedSpineSanitizeError();
            }
            this.assertSpineSanitizerReady();
            const rendered = await originalRender.call(section, request);
            if (this.spineSanitizerError) {
              clearSpineSectionState(section);
              throw this.spineSanitizerError;
            }
            if (this.destroyed) {
              clearSpineSectionState(section);
              throw createAbortedSpineSanitizeError();
            }
            const sectionDoc = section.document;
            if (
              !sectionDoc ||
              hasDocumentParserError(sectionDoc) ||
              !this.sanitizedDocuments.has(sectionDoc)
            ) {
              clearSpineSectionState(section);
              throw this.recordSpineSanitizerFailure(
                new Error('EPUB chapter was not sanitized before serialization.'),
                false,
              );
            }
            return rendered;
          };
        }
      }
    }
  }

  private assertSpineSanitizerReady(): void {
    if (this.spineSanitizerError) {
      throw this.spineSanitizerError;
    }
    const book = this.book as unknown as EpubBookLike;
    const contentHook = book.spine?.hooks?.content;
    if (
      !contentHook ||
      typeof contentHook !== 'object' ||
      contentHook !== this.installedSpineContentHook ||
      !this.installedSpineHookTask ||
      typeof contentHook.register !== 'function' ||
      typeof contentHook.trigger !== 'function' ||
      typeof contentHook.list !== 'function'
    ) {
      throw this.recordSpineSanitizerFailure(
        new Error('EPUB spine content sanitizer hook is unavailable.'),
        false,
      );
    }
    let registered: unknown;
    try {
      registered = contentHook.list();
    } catch (error) {
      throw this.recordSpineSanitizerFailure(error, false);
    }
    if (!Array.isArray(registered) || !registered.includes(this.installedSpineHookTask)) {
      throw this.recordSpineSanitizerFailure(
        new Error('EPUB spine content sanitizer hook was removed before render.'),
        false,
      );
    }
    this.guardSpineSections(book);
  }

  /**
   * Receives validated external `http:`/`https:` links the reader activates. Without a handler,
   * external links stay inert. The session never opens them itself.
   */
  setExternalLinkHandler(handler: ((url: string, opener: HTMLElement) => void) | null): void {
    this.onExternalLink = handler;
  }

  /**
   * Streams horizontal page drags in paginated flow. When the handler returns `true` for an
   * `end` update it owns the page turn (for example to finish an animation first); otherwise
   * the session turns the page through `onTap` as it does for plain swipes.
   */
  setSwipeDragHandler(handler: ((drag: ReaderSwipeDrag) => boolean) | null): void {
    if (!handler) this.cancelSwipeDrag();
    this.onSwipeDrag = handler;
  }

  private cancelSwipeDrag(): void {
    const gesture = this.touchGesture;
    if (gesture?.dragging) {
      gesture.dragging = false;
      this.onSwipeDrag?.({ phase: 'cancel' });
    }
  }

  async open(
    target: HTMLElement,
    cfi: string | null,
    serverXPath: string | null,
    serverPercentage: number | null,
    appearance: Appearance,
    onLocation: (
      location: ReaderLocation,
      origin: ReaderLocationOrigin,
      returnTarget?: ReaderLinkReturnTarget,
    ) => void,
    onTap: (zone: 'previous' | 'center' | 'next') => void,
    onSelection?: (selection: ReaderSelection | null) => void,
    onKeyboardNavigation?: (event: KeyboardEvent) => void,
    onIllustration?: (illustration: ReaderIllustration, opener: FocusableTarget | null) => void,
    onContentFocusChange?: () => void,
    onFootnotePopover?: (
      popover: ReaderFootnotePopover | null,
      opener: FocusableTarget | null,
    ) => void,
  ): Promise<boolean> {
    try {
      this.assertSpineSanitizerReady();
      if (this.destroyed) return false;
      this.onIllustration = onIllustration ?? null;
      this.onFootnotePopover = onFootnotePopover ?? null;
      this.viewportTarget = target;
      this.tapBoundsTarget = target.closest<HTMLElement>('.reader-shell') ?? target;
      this.appearance = appearance;
      this.createRendition(target, appearance);
      this.observeViewport(target);
    } catch (error) {
      this.destroy();
      throw error;
    }
    if (onSelection) {
      this.contentSelectionHook = (contents: Contents) => {
        if (!this.isContentsAlive(contents)) return;
        const frame = contents.window?.frameElement as Node | null | undefined;
        if (frame) this.contentsFrames.set(contents, frame);
        disableEpubSelectionListeners(contents as unknown as EpubRuntimeContents);
        this.registerContentFocusAndLinks(contents);
        let timer: ReturnType<typeof setTimeout> | null = null;
        let disposed = false;
        let tabKeyActive = false;
        let blurredByTab = false;
        let tabResetTimer: ReturnType<typeof setTimeout> | null = null;

        const cancelTimer = () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
        };
        const clearTabTimer = () => {
          if (tabResetTimer !== null) {
            clearTimeout(tabResetTimer);
            tabResetTimer = null;
          }
        };
        const clearBlurGuard = () => {
          clearTabTimer();
          tabKeyActive = false;
          blurredByTab = false;
        };
        const cancelPending = () => {
          cancelTimer();
          clearBlurGuard();
        };
        const shouldPreserveOnTabBlur = () => {
          const frameEl = contents.window.frameElement as HTMLElement | null | undefined;
          const frameLostFocus = frameEl
            ? frameEl.ownerDocument.activeElement !== frameEl
            : typeof contents.document.hasFocus === 'function'
              ? !contents.document.hasFocus()
              : false;
          return blurredByTab || (tabKeyActive && frameLostFocus);
        };
        const emitSelection = () => {
          if (disposed || !this.isContentsAlive(contents)) return;
          if (
            typeof contents.sectionIndex === 'number' &&
            typeof this.current?.start?.index === 'number' &&
            contents.sectionIndex !== this.current.start.index
          ) {
            return;
          }
          const selection = contents.window.getSelection();
          const hasRange = Boolean(selection && !selection.isCollapsed && selection.rangeCount);
          const text = hasRange ? normalizePassageText(selection!.toString()) : '';
          if (!hasRange || !text) {
            if (shouldPreserveOnTabBlur()) return;
            onSelection(null);
            return;
          }
          blurredByTab = false;
          try {
            onSelection({ cfi: contents.cfiFromRange(selection!.getRangeAt(0)), text });
          } catch {
            // Selection can change while a section is being replaced.
          }
        };
        const flushPending = () => {
          if (timer === null) return;
          cancelTimer();
          emitSelection();
        };
        const handleKeydown = (event: KeyboardEvent) => {
          if (event.key === 'Tab') {
            flushPending();
            tabKeyActive = true;
            clearTabTimer();
            tabResetTimer = setTimeout(() => {
              tabResetTimer = null;
              tabKeyActive = false;
            }, 0);
          } else {
            if (event.key === 'Escape') flushPending();
            clearBlurGuard();
          }
        };
        const handleWindowBlur = () => {
          if (tabKeyActive) blurredByTab = true;
        };
        const handleFocusOut = (event: FocusEvent) => {
          if (tabKeyActive && !event.relatedTarget) blurredByTab = true;
        };
        const handler = () => {
          if (disposed || !this.isContentsAlive(contents)) {
            cancelPending();
            return;
          }
          const selection = contents.window.getSelection();
          const hasRange = Boolean(selection && !selection.isCollapsed && selection.rangeCount);
          const text = hasRange ? normalizePassageText(selection!.toString()) : '';
          if (!hasRange || !text) {
            cancelTimer();
            if (shouldPreserveOnTabBlur()) return;
            onSelection(null);
            return;
          }
          blurredByTab = false;
          cancelTimer();
          timer = setTimeout(() => {
            timer = null;
            emitSelection();
          }, SELECTION_DEBOUNCE_MS);
        };
        contents.document.addEventListener('keydown', handleKeydown, true);
        contents.document.addEventListener('focusout', handleFocusOut);
        contents.document.addEventListener('focusin', clearBlurGuard);
        contents.document.addEventListener('pointerdown', clearBlurGuard);
        contents.document.addEventListener('mousedown', clearBlurGuard);
        contents.document.addEventListener('selectionchange', handler, { passive: true });
        contents.document.addEventListener('pointerup', flushPending, { passive: true });
        contents.document.addEventListener('mouseup', flushPending, { passive: true });
        contents.document.addEventListener('touchend', flushPending, { passive: true });
        contents.window.addEventListener?.('blur', handleWindowBlur);
        contents.window.addEventListener?.('focus', clearBlurGuard);
        this.pendingSelectionCancels.add(cancelPending);
        this.addContentCleanup(contents, () => {
          disposed = true;
          cancelPending();
          this.pendingSelectionCancels.delete(cancelPending);
          contents.document.removeEventListener('keydown', handleKeydown, true);
          contents.document.removeEventListener('focusout', handleFocusOut);
          contents.document.removeEventListener('focusin', clearBlurGuard);
          contents.document.removeEventListener('pointerdown', clearBlurGuard);
          contents.document.removeEventListener('mousedown', clearBlurGuard);
          contents.document.removeEventListener('selectionchange', handler);
          contents.document.removeEventListener('pointerup', flushPending);
          contents.document.removeEventListener('mouseup', flushPending);
          contents.document.removeEventListener('touchend', flushPending);
          contents.window.removeEventListener?.('blur', handleWindowBlur);
          contents.window.removeEventListener?.('focus', clearBlurGuard);
        });
      };
    } else {
      this.contentSelectionHook = null;
    }
    this.onLocation = onLocation;
    this.onSelection = onSelection;
    this.applyRelocation = (location, allowReflow = true) => {
      const reflowToken =
        this.synchronousNavigationDepth === 0
          ? this.activeReflowTokens.values().next().value
          : undefined;
      if (reflowToken !== undefined) {
        this.activeReflowTokens.delete(reflowToken);
      }
      const isInFlightNavigationReflow =
        reflowToken !== undefined &&
        this.activeNavigationGeneration !== null &&
        this.activeNavigationGeneration === this.locationGeneration;
      const consumeNonUserReport = () => {
        if (this.pendingReports[0]?.operation === null) {
          this.pendingReports.shift();
        }
      };
      const pendingJump = this.pendingJumpOperation;
      if (pendingJump) {
        if (
          !this.isCurrentLocationOperation(pendingJump.generation) ||
          this.resizeRevision !== pendingJump.resizeRevision
        ) {
          this.pendingJumpOperation = null;
        } else if (this.matchesPendingJump(location, pendingJump)) {
          consumeNonUserReport();
          this.pendingJumpOperation = null;
          this.userScrolledSinceRelocation = false;
          this.settledJumpLocation = {
            generation: pendingJump.generation,
            resizeRevision: pendingJump.resizeRevision,
            cfi: location.start.cfi,
          };
          this.illustrationGeneration += 1;
          const prevCfi = pendingJump.returnTarget?.cfi ?? this.current?.start.cfi ?? null;
          const isJump =
            pendingJump.origin === 'jump' && pendingJump.returnTarget?.cfi !== location.start.cfi;
          const origin: ReaderLocationOrigin = isJump ? 'jump' : 'restore';
          const returnTarget = isJump ? pendingJump.returnTarget : null;
          if (prevCfi !== location.start.cfi) {
            this.cancelPendingSelections();
            onSelection?.(null);
          }
          this.current = location;
          this.initialDisplayTarget = null;
          if (this.rendition && 'manager' in this.rendition) {
            (this.rendition as { location?: Location }).location = location;
          }
          this.syncScrollLock();
          this.flushPreReflowCaptures();
          this.syncVisibleColumnLinks();
          this.reportLocation(location, origin, returnTarget);
          if (this.reflowPending && !this.hasPendingNavigation()) {
            this.reflowPending = false;
            if (allowReflow) {
              this.reflowAnchorCfi = location.start.cfi;
              this.preserveCfi(this.reflowAnchorCfi, this.locationGeneration);
            }
          }
          // This relocation was processed and reported above, so a completed
          // page turn it settles on counts as seen; flush a resize deferred
          // behind it instead of stranding it past this early return.
          this.markHeadSawPostCompleteRelocation();
          if (allowReflow) {
            this.flushPendingViewportResize(!this.hasUncompletedPendingPageTurn());
          }
          return;
        } else {
          consumeNonUserReport();
          return;
        }
      }

      const activeJump = this.activeJump;
      if (activeJump) {
        if (
          !this.isCurrentLocationOperation(activeJump.generation) ||
          this.resizeRevision !== activeJump.resizeRevision
        ) {
          this.activeJump = null;
        } else if (activeJump.suppressIntermediate) {
          consumeNonUserReport();
          if (
            this.displayOperationCount > 0 &&
            activeJump.targetHref !== null &&
            this.matchesSpineHref(location.start.href, activeJump.targetHref)
          ) {
            this.current = location;
            this.initialDisplayTarget = null;
            if (this.rendition && 'manager' in this.rendition) {
              (this.rendition as { location?: Location }).location = location;
            }
          }
          return;
        }
      }

      const settledJump = this.settledJumpLocation;
      if (settledJump) {
        if (
          !this.isCurrentLocationOperation(settledJump.generation) ||
          this.resizeRevision !== settledJump.resizeRevision ||
          this.reflowPending
        ) {
          this.settledJumpLocation = null;
        } else if (location.start.cfi !== settledJump.cfi) {
          const liveLocation = this.readCurrentRenditionLocation();
          if (liveLocation === null || liveLocation.start.cfi === settledJump.cfi) {
            consumeNonUserReport();
            // Duplicate-suppressed, but still a post-completion relocation
            // for any queued completed page turn: mark it seen and flush a
            // resize deferred behind it rather than stranding the resize
            // past this early return (no later relocation may arrive).
            this.markHeadSawPostCompleteRelocation();
            if (allowReflow) {
              this.flushPendingViewportResize(!this.hasUncompletedPendingPageTurn());
            }
            return;
          }
          this.settledJumpLocation = null;
        } else if (
          this.current?.start.cfi === settledJump.cfi &&
          this.current.start.displayed.page === location.start.displayed.page &&
          this.current.start.displayed.total === location.start.displayed.total
        ) {
          consumeNonUserReport();
          this.markHeadSawPostCompleteRelocation();
          if (allowReflow) {
            this.flushPendingViewportResize(!this.hasUncompletedPendingPageTurn());
          }
          return;
        }
      }

      const prevStart = this.current?.start ?? null;
      const reportEntry = this.pendingReports.length > 0 ? this.pendingReports.shift()! : undefined;
      const matchedLink = this.matchPendingLinkRelocation(location);
      const isNonUserReport =
        reportEntry !== undefined && reportEntry.operation === null && !reportEntry.userScroll;
      const isAbortedUserReport =
        reportEntry?.operation !== null &&
        reportEntry?.operation !== undefined &&
        reportEntry.operation.aborted;
      let origin: ReaderLocationOrigin;
      let returnTarget: ReaderLinkReturnTarget | null;
      let isUserNavigation = false;
      let settledCompletedPageTurn = false;

      if (matchedLink) {
        this.pendingLinkOperation = null;
        this.userScrolledSinceRelocation = false;
        origin = 'link';
        returnTarget = matchedLink.returnTarget;
        this.illustrationGeneration += 1;
        if (matchedLink.startCfi !== location.start.cfi) {
          this.cancelPendingSelections();
          onSelection?.(null);
        }
      } else {
        if (isInFlightNavigationReflow && reportEntry?.operation) {
          reportEntry.operation.reportQueued = false;
        }
        const rawHead =
          isNonUserReport || isAbortedUserReport || isInFlightNavigationReflow
            ? null
            : (this.pendingNavigations[0] ?? null);
        const head = rawHead?.dispatched ? rawHead : null;
        const previousStart = prevStart
          ? { cfi: prevStart.cfi, href: prevStart.href }
          : (head?.initialStart ?? null);
        const startCfi = previousStart?.cfi ?? null;
        const cfiChanged = startCfi ? startCfi !== location.start.cfi : !this.reflowPending;
        const sameResizeSinceCompletion =
          head !== null &&
          ((head.completed && head.completedResizeRevision === this.resizeRevision) ||
            (reportEntry?.operation === head && !this.inResizeExecution));
        const exactReturnTarget =
          head !== null &&
          head.origin === 'return' &&
          sameResizeSinceCompletion &&
          (head.targetCfi === null || head.targetCfi === location.start.cfi);
        const coalescedFollowUp =
          head !== null &&
          sameResizeSinceCompletion &&
          head.coalescedCfi !== null &&
          head.coalescedCfi === location.start.cfi;
        const coalescedOvershoot =
          head !== null &&
          head.origin === 'return' &&
          !cfiChanged &&
          sameResizeSinceCompletion &&
          this.pendingNavigations.length > 1 &&
          this.pendingNavigations[1]!.completed &&
          this.pendingNavigations[1]!.completedResizeRevision === this.resizeRevision;
        const sameCfiPageTurn =
          head !== null &&
          sameResizeSinceCompletion &&
          this.isSameCfiPageTurn(head, prevStart, location);
        isUserNavigation =
          head !== null &&
          (cfiChanged ||
            sameCfiPageTurn ||
            exactReturnTarget ||
            coalescedFollowUp ||
            coalescedOvershoot);
        if (
          isUserNavigation ||
          (prevStart !== null &&
            (prevStart.cfi !== location.start.cfi ||
              prevStart.index !== location.start.index ||
              prevStart.displayed.page !== location.start.displayed.page))
        ) {
          this.illustrationGeneration += 1;
        }
        const hasUserScroll = this.userScrolledSinceRelocation || Boolean(reportEntry?.userScroll);
        const isUserScrollNavigation =
          this.isScrolledFlow() &&
          hasUserScroll &&
          !isNonUserReport &&
          !isAbortedUserReport &&
          !isInFlightNavigationReflow &&
          head === null &&
          prevStart !== null &&
          (prevStart.cfi !== location.start.cfi ||
            prevStart.index !== location.start.index ||
            prevStart.displayed.page !== location.start.displayed.page);
        if (isUserScrollNavigation || isUserNavigation) {
          this.userScrolledSinceRelocation = false;
        }
        origin =
          isUserNavigation && head ? head.origin : isUserScrollNavigation ? 'page' : 'restore';
        returnTarget =
          isUserNavigation && (origin === 'link' || origin === 'jump') ? previousStart : null;
        if (startCfi !== location.start.cfi) {
          this.cancelPendingSelections();
          onSelection?.(null);
        }
        const settledOwnSameCfiReport =
          head !== null &&
          reportEntry?.operation === head &&
          sameResizeSinceCompletion &&
          !cfiChanged;
        if (
          head &&
          (isUserNavigation ||
            settledOwnSameCfiReport ||
            (head.origin === 'link' && this.displayOperationCount === 0))
        ) {
          this.pendingNavigations.shift();
          const nextOp = this.pendingNavigations[0];
          if (
            isUserNavigation &&
            nextOp &&
            nextOp.completed &&
            (head.targetCfi === null ||
              location.start.cfi !== head.targetCfi ||
              nextOp.targetCfi === location.start.cfi)
          ) {
            nextOp.coalescedCfi = location.start.cfi;
          }
        } else if (head && sameResizeSinceCompletion && !cfiChanged) {
          head.sawPostCompleteSameCfi = true;
          settledCompletedPageTurn = head.origin === 'page' && head.completed;
        } else if (
          !isUserNavigation &&
          this.pendingNavigations[0] &&
          !this.pendingNavigations[0].initialStart
        ) {
          this.pendingNavigations[0].initialStart = {
            cfi: location.start.cfi,
            href: location.start.href,
          };
        }
        // Any other processed relocation for a still-queued completed page
        // turn (e.g. the resize revision moved since completion, so the
        // same-CFI branch above did not fire) also counts as seen: the
        // flush below applies a pending resize now, and the ResizeObserver
        // applies a later-arriving one instead of deferring indefinitely.
        if (
          head &&
          head.origin === 'page' &&
          head.completed &&
          this.pendingNavigations.includes(head)
        ) {
          head.sawPostCompleteSameCfi = true;
          settledCompletedPageTurn = true;
        }
      }

      this.current = location;
      this.initialDisplayTarget = null;
      if (this.rendition && 'manager' in this.rendition) {
        (this.rendition as { location?: Location }).location = location;
      }
      this.syncScrollLock();
      this.flushPreReflowCaptures();
      this.syncVisibleColumnLinks();
      if (matchedLink) {
        this.focusLinkDestination(matchedLink);
      }
      const suppressDuplicateInitialRestore =
        !matchedLink &&
        isNonUserReport &&
        !isUserNavigation &&
        this.initialRestoreReportedCfi !== null &&
        this.initialRestoreReportedCfi === location.start.cfi;
      this.initialRestoreReportedCfi = null;
      if (!suppressDuplicateInitialRestore) {
        this.reportLocation(location, origin, returnTarget);
      }
      const shouldAnchorReflow = allowReflow && this.reflowPending && !this.hasPendingNavigation();
      if (this.reflowPending && !this.hasPendingNavigation()) {
        this.reflowPending = false;
        if (allowReflow) {
          this.reflowAnchorCfi = location.start.cfi;
        }
      }
      // A same-CFI relocation settles a completed page turn without shifting
      // it from the pending queue, so it would otherwise defer a viewport
      // resize forever; flush once no uncompleted page turn remains.
      const canFlushDeferredResize =
        !this.hasPendingPageTurn() ||
        (settledCompletedPageTurn && !this.hasUncompletedPendingPageTurn());
      const resized =
        allowReflow &&
        canFlushDeferredResize &&
        this.flushPendingViewportResize(settledCompletedPageTurn);
      if (shouldAnchorReflow && (!resized || !this.rendition?.location?.start?.cfi)) {
        this.preserveCfi(location.start.cfi, this.locationGeneration);
      }
    };
    this.relocated = (location) => {
      this.applyRelocation?.(location, true);
    };

    this.renderedListener = (section, view) => {
      this.handleViewRendered(section, view);
      this.syncViewExpansion(view);
      this.syncScrollLock();
      this.syncHighlightUnderlayStacking();
      this.syncVisibleColumnLinks();
      this.flushPendingViewportResize();
    };
    this.displayedListener = (section, view) => {
      this.renderedListener?.(section, view);
      this.applyPendingPreviousColumnScroll(section);
    };
    this.removedListener = (_section, view) => {
      this.disposeHighlightView(view);
    };
    this.resizedListener = (size) => {
      this.layoutGeneration += 1;
      this.handlingResizedEvent = true;
      this.resizeRevision += 1;
      const nextWidth = size?.width ? Math.floor(size.width) : 0;
      const nextHeight = size?.height ? Math.floor(size.height) : 0;
      if (nextWidth > 0 && nextHeight > 0) {
        this.appliedStageSize = { width: nextWidth, height: nextHeight };
      }
      if (this.activeTargetOperations > 0 && this.rendition) {
        setWritableRenditionLocation(this.rendition, undefined);
      }
      this.cancelPendingSelections();
      this.cleanupDetachedContents();
      this.invalidateTextNodeCache();
      const manager = this.getManager();
      if (
        manager?._stageSize &&
        nextWidth > 0 &&
        nextHeight > 0 &&
        Math.floor(manager._stageSize.width) === nextWidth &&
        Math.floor(manager._stageSize.height) === nextHeight
      ) {
        this.recordAppliedLayoutState(manager);
      } else {
        this.appliedLayoutState = null;
      }
      this.syncActiveHighlights(true);
      this.syncViewportScrollAndLinks();
      const pendingLink = this.pendingLinkOperation;
      if (pendingLink && pendingLink.displayControlled && this.rendition) {
        const retryAttemptId = pendingLink.activeAttemptId + 1;
        if (retryAttemptId > MAX_RESIZE_DISPLAY_ATTEMPTS) {
          this.pendingLinkOperation = null;
        } else {
          pendingLink.activeAttemptId = retryAttemptId;
          pendingLink.settledAttemptId = 0;
          queueMicrotask(() => {
            if (
              this.pendingLinkOperation === pendingLink &&
              pendingLink.activeAttemptId === retryAttemptId &&
              this.isCurrentLocationOperation(pendingLink.generation)
            ) {
              void this.executeLinkNavigation(pendingLink, retryAttemptId);
            }
          });
        }
      }
      if (
        this.rendition &&
        !this.rendition.location?.start?.cfi &&
        this.activeTargetOperations === 0 &&
        this.initialDisplayTarget !== null
      ) {
        const fallbackTarget = this.initialDisplayTarget;
        void this.runDisplayOperation(() =>
          fallbackTarget ? this.rendition!.display(fallbackTarget) : this.rendition!.display(),
        ).catch(() => {});
      }
    };
    const emitTapAtClientPoint = (clientX: number, clientY: number, contents?: Contents): void => {
      if (this.isScrolledFlow()) {
        onTap('center');
        return;
      }
      const boundsElement = this.tapBoundsTarget ?? target;
      const bounds = boundsElement.getBoundingClientRect();
      if (bounds.width <= 0) return;
      const xRatio = (clientX - bounds.left) / bounds.width;
      const yRatio = bounds.height > 0 ? (clientY - bounds.top) / bounds.height : 0;
      const zone = resolveReaderTapZone(
        xRatio,
        yRatio,
        this.readingDirection(contents),
        this.appearance?.tapZones ?? defaultAppearance.tapZones,
      );
      if (zone !== 'center') this.illustrationGeneration += 1;
      onTap(zone);
    };
    this.contentTouchStart = (event, contents) => {
      if (contents?.document) this.registerContentFocusAndLinks(contents);
      const touches = event.touches;
      if (!touches || touches.length !== 1) {
        this.cancelSwipeDrag();
        if (this.touchGesture) this.touchGesture.aborted = true;
        else {
          this.touchGesture = {
            identifier: null,
            startX: 0,
            startY: 0,
            maxTravel: 0,
            startWallTime: Date.now(),
            startEventTime: null,
            aborted: true,
          };
        }
        this.suppressClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
        return;
      }
      this.cancelSwipeDrag();
      const touch = touches[0]!;
      const point = this.getEventViewportPoint(touch, contents);
      const eventTarget = event.target as Element | null;
      const interactiveControl = Boolean(
        eventTarget?.closest?.('input, select, textarea, [contenteditable="true"]'),
      );
      const nonCollapsed = this.hasNonCollapsedSelection(contents);
      this.selectionActive = nonCollapsed;
      if (!point) {
        this.touchGesture = null;
        return;
      }
      this.touchGesture = {
        identifier: typeof touch.identifier === 'number' ? touch.identifier : null,
        startX: point.x,
        startY: point.y,
        maxTravel: 0,
        startWallTime: Date.now(),
        startEventTime:
          typeof event.timeStamp === 'number' && Number.isFinite(event.timeStamp)
            ? event.timeStamp
            : null,
        aborted: Boolean(event.defaultPrevented) || interactiveControl || nonCollapsed,
      };
    };
    this.contentTouchMove = (event, contents) => {
      const gesture = this.touchGesture;
      if (!gesture) return;
      const touches = event.touches;
      if (!touches || touches.length !== 1) {
        this.cancelSwipeDrag();
        gesture.aborted = true;
        this.suppressClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
        return;
      }
      const touch = touches[0]!;
      if (
        gesture.identifier !== null &&
        typeof touch.identifier === 'number' &&
        touch.identifier !== gesture.identifier
      ) {
        this.cancelSwipeDrag();
        gesture.aborted = true;
        this.suppressClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
        return;
      }
      if (this.hasNonCollapsedSelection(contents)) {
        this.cancelSwipeDrag();
        gesture.aborted = true;
      }
      const point = this.getEventViewportPoint(touch, contents);
      if (!point) return;
      const deltaX = point.x - gesture.startX;
      const deltaY = point.y - gesture.startY;
      const travel = Math.hypot(deltaX, deltaY);
      if (travel > gesture.maxTravel) gesture.maxTravel = travel;
      this.updateSwipeDrag(gesture, deltaX, deltaY, contents);
    };
    this.contentTouchEnd = (event, contents) => {
      const gesture = this.touchGesture;
      if (!gesture) return;
      const remainingTouches = event.touches?.length ?? 0;
      if (remainingTouches > 0) {
        gesture.aborted = true;
        this.suppressClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
        return;
      }
      this.touchGesture = null;
      const now = Date.now();
      const changed = event.changedTouches?.[0];
      if (
        !changed ||
        (gesture.identifier !== null &&
          typeof changed.identifier === 'number' &&
          changed.identifier !== gesture.identifier)
      ) {
        this.suppressClickUntil = now + TOUCH_CLICK_SUPPRESS_MS;
        return;
      }
      const point = this.getEventViewportPoint(changed, contents);
      const deltaX = point ? point.x - gesture.startX : 0;
      const deltaY = point ? point.y - gesture.startY : 0;
      const maxTravel = Math.max(gesture.maxTravel, Math.hypot(deltaX, deltaY));
      const nonCollapsed = this.hasNonCollapsedSelection(contents);
      if (maxTravel > POINTER_DRAG_SLOP_PX || gesture.aborted || nonCollapsed) {
        this.suppressClickUntil = now + TOUCH_CLICK_SUPPRESS_MS;
      } else if (point && !event.defaultPrevented) {
        this.suppressClickUntil = 0;
      }
      if (
        !point ||
        gesture.aborted ||
        nonCollapsed ||
        event.defaultPrevented ||
        this.isScrolledFlow()
      ) {
        if (gesture.dragging) this.onSwipeDrag?.({ phase: 'cancel' });
        return;
      }
      const wallElapsed = Math.max(0, now - gesture.startWallTime);
      const eventElapsed =
        gesture.startEventTime !== null &&
        typeof event.timeStamp === 'number' &&
        Number.isFinite(event.timeStamp) &&
        event.timeStamp >= gesture.startEventTime
          ? event.timeStamp - gesture.startEventTime
          : 0;
      if (gesture.dragging && this.onSwipeDrag) {
        const dragAction = resolveReaderDragAction(
          deltaX,
          deltaY,
          Math.max(wallElapsed, eventElapsed),
          this.viewportTarget?.clientWidth ?? 0,
          this.readingDirection(contents),
        );
        if (dragAction) this.illustrationGeneration += 1;
        const handled = this.onSwipeDrag({ phase: 'end', deltaX, action: dragAction });
        if (dragAction && !handled) onTap(dragAction);
        return;
      }
      const action = resolveReaderSwipeAction(
        deltaX,
        deltaY,
        Math.max(wallElapsed, eventElapsed),
        this.readingDirection(contents),
        this.contentAxis(contents),
      );
      if (action) {
        this.illustrationGeneration += 1;
        onTap(action);
      }
    };
    this.contentMouseDown = (event, contents) => {
      if (contents?.document) this.registerContentFocusAndLinks(contents);
      if (typeof event.button === 'number' && event.button !== 0) return;
      this.cancelMouseClickUntil = 0;
      const point = this.getEventViewportPoint(event, contents);
      const nonCollapsed = this.hasNonCollapsedSelection(contents);
      this.selectionActive = nonCollapsed;
      this.mouseGesture = {
        startX: point?.x ?? 0,
        startY: point?.y ?? 0,
        maxTravel: 0,
        aborted: nonCollapsed,
      };
    };
    this.contentMouseMove = (event, contents) => {
      const gesture = this.mouseGesture;
      if (!gesture) return;
      if (this.hasNonCollapsedSelection(contents)) {
        gesture.aborted = true;
      }
      const point = this.getEventViewportPoint(event, contents);
      if (!point) return;
      const travel = Math.hypot(point.x - gesture.startX, point.y - gesture.startY);
      if (travel > gesture.maxTravel) gesture.maxTravel = travel;
      if (gesture.maxTravel > POINTER_DRAG_SLOP_PX) gesture.aborted = true;
    };
    this.contentMouseUp = (event, contents) => {
      const gesture = this.mouseGesture;
      if (!gesture) return;
      this.mouseGesture = null;
      const point = this.getEventViewportPoint(event, contents);
      if (point) {
        const travel = Math.hypot(point.x - gesture.startX, point.y - gesture.startY);
        if (travel > gesture.maxTravel) gesture.maxTravel = travel;
      }
      if (
        gesture.aborted ||
        gesture.maxTravel > POINTER_DRAG_SLOP_PX ||
        this.hasNonCollapsedSelection(contents)
      ) {
        this.cancelMouseClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
      }
    };
    this.contentClick = (event, contents) => {
      if (this.consumeSuppressedClick(event)) return;
      const gestureMoved = this.pointerGesture?.moved ?? false;
      this.pointerGesture = null;
      if (this.hasNonCollapsedSelection(contents)) return;
      if (gestureMoved || Date.now() - this.lastContentScrollAt < RECENT_SCROLL_GUARD_MS) return;
      const eventTarget = event.target as Element | null;
      if (this.isScrollbarClick(event, eventTarget)) return;
      const link = eventTarget?.closest?.(FOCUSABLE_LINK_SELECTOR) ?? null;
      if (link) {
        const href = link.getAttribute('href') ?? '';
        const alreadyHandled =
          typeof event === 'object' && event !== null
            ? this.handledLinkEvents.has(event as Event)
            : false;
        if (!alreadyHandled && isSafeEpubReference(href, 'link')) {
          this.activateContentLink(link, contents, false);
        }
        return;
      }
      if (
        event.defaultPrevented ||
        eventTarget?.closest?.(
          'button, input, select, textarea, audio, video, [contenteditable="true"]',
        )
      ) {
        return;
      }
      const media = eventTarget?.closest?.('svg, img') ?? null;
      const mediaRoot = media ? resolveIllustrationMediaRoot(media) : null;
      if (mediaRoot && this.onIllustration) {
        const alreadyHandledIllustration =
          typeof event === 'object' && event !== null
            ? this.handledIllustrationEvents.has(event as Event)
            : false;
        if (alreadyHandledIllustration) return;
        const doc = contents.document ?? mediaRoot.ownerDocument;
        const win = contents.window ?? doc?.defaultView ?? null;
        if (doc && isStandaloneIllustrationElement(mediaRoot, doc, win)) {
          const frameElement = (contents.window?.frameElement as HTMLElement | null) ?? null;
          const docActive = doc.activeElement;
          const active = activeElement();
          const opener: FocusableTarget | null =
            mediaRoot.hasAttribute(ILLUSTRATION_CONTROL_ATTR) || docActive === mediaRoot
              ? mediaRoot
              : active && active !== document.body && active !== document.documentElement
                ? active
                : frameElement;
          void this.handleIllustrationTap(mediaRoot, contents, opener);
          return;
        }
      }
      const frame = contents.window.frameElement;
      if (!frame) return;
      // EPUB.js lays out multiple pages in one iframe and scrolls it past the viewport.
      const frameRect = frame.getBoundingClientRect();
      emitTapAtClientPoint(
        frameRect.left + event.clientX,
        frameRect.top + (event.clientY ?? 0),
        contents,
      );
    };
    if (onKeyboardNavigation || onContentFocusChange) {
      this.keyboardNavigation = onKeyboardNavigation ?? null;
      this.contentFocusChange = onContentFocusChange ?? null;
      this.contentKeyboardHook = (contents: Contents) => {
        if (!this.isContentsAlive(contents)) return;
        const frame = contents.window?.frameElement as Node | null | undefined;
        if (frame) this.contentsFrames.set(contents, frame);
        const listener = this.keyboardNavigation;
        const focusListener = this.contentFocusChange;
        const doc = contents.document;
        if (!doc || (!listener && !focusListener)) return;
        for (const existing of this.keydownDocuments) {
          if (!existing.defaultView) {
            if (listener) existing.removeEventListener('keydown', listener);
            if (focusListener) {
              existing.removeEventListener('focusin', focusListener);
              existing.removeEventListener('focusout', focusListener);
            }
            this.keydownDocuments.delete(existing);
          }
        }
        if (listener) doc.addEventListener('keydown', listener, { passive: false });
        if (focusListener) {
          doc.addEventListener('focusin', focusListener);
          doc.addEventListener('focusout', focusListener);
        }
        this.keydownDocuments.add(doc);
        this.addContentCleanup(contents, () => {
          if (listener) doc.removeEventListener('keydown', listener);
          if (focusListener) {
            doc.removeEventListener('focusin', focusListener);
            doc.removeEventListener('focusout', focusListener);
          }
          this.keydownDocuments.delete(doc);
          focusListener?.();
        });
      };
    } else {
      this.contentKeyboardHook = null;
    }
    this.attachRenditionHooksAndListeners();
    this.viewportClick = (event: MouseEvent) => {
      if (this.consumeSuppressedClick(event)) return;
      if (event.defaultPrevented) return;
      if (target.hasAttribute('inert') || (target as HTMLElement & { inert?: boolean }).inert) {
        return;
      }
      const eventTarget = event.target as Element | null;
      if (!eventTarget) return;
      const boundsElement = this.tapBoundsTarget ?? target;
      const allowShellTarget =
        boundsElement === target || !boundsElement.hasAttribute('data-reader-shell-tap');
      if (!(allowShellTarget && eventTarget === boundsElement) && !target.contains(eventTarget)) {
        return;
      }
      if (
        eventTarget.closest?.(
          'button, a, input, select, textarea, [role="dialog"], [role="alertdialog"], [contenteditable="true"]',
        )
      ) {
        return;
      }
      if (this.getActiveContents().some((item) => this.hasNonCollapsedSelection(item))) return;
      emitTapAtClientPoint(event.clientX, event.clientY ?? 0);
    };
    this.tapBoundsTarget.addEventListener('click', this.viewportClick);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.restoreInitialPosition(cfi, serverXPath, serverPercentage, appearance),
        this.bookOpenFailed,
        this.spineSanitizerFailedPromise,
        this.destroyedPromise.then(() => false),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new ReaderMessageError(
                  { key: 'reader.error.epubOpenTimedOut' },
                  'Opening this EPUB timed out.',
                ),
              ),
            15000,
          );
        }),
      ]);
    } catch (error) {
      this.destroy();
      throw error;
    } finally {
      clearTimeout(timer);
      this.detachBookOpenError();
    }
  }

  setInitialRestoreFallback(fallback: ReaderInitialRestoreFallback | null): void {
    this.initialRestoreFallback = fallback;
    this.initialRestoreFallbackUsed = false;
    this.initialRestoreFallbackRestored = false;
  }

  didUseInitialRestoreFallback(): boolean {
    return this.initialRestoreFallbackUsed;
  }

  didRestoreInitialFallbackPosition(): boolean {
    return this.initialRestoreFallbackRestored;
  }

  private detachBookOpenError(): void {
    if (this.rejectBookOpen === null) return;
    this.rejectBookOpen = null;
    this.book.off?.('openFailed', this.handleBookOpenFailed);
  }

  private async restoreInitialPosition(
    cfi: string | null,
    serverXPath: string | null,
    serverPercentage: number | null,
    appearance: Appearance,
  ): Promise<boolean> {
    const rendition = this.rendition;
    if (!rendition) return false;
    this.applyAppearance(appearance);
    const restoreGeneration = this.beginRestoreOperation();
    await rendition.started;
    if (this.spineSanitizerError) throw this.spineSanitizerError;
    if (this.destroyed || !this.rendition) return false;
    this.renditionStarted = true;
    this.assertSpineSanitizerReady();
    this.instrumentRenditionManager();
    this.installViewExpansion(rendition);
    this.installRenditionHooks();
    this.bindEpubContainer();
    if (!this.isCurrentLocationOperation(restoreGeneration)) return false;
    this.applyPreDisplayStageSettings(this.appearance ?? appearance);
    let outcome: { displayed: boolean; restoredSaved: boolean };
    this.activeTargetOperations += 1;
    try {
      outcome = await this.restoreInitialLocation(
        cfi,
        serverXPath,
        serverPercentage,
        restoreGeneration,
      );
    } finally {
      this.activeTargetOperations = Math.max(0, this.activeTargetOperations - 1);
      if (this.activeTargetOperations === 0) this.flushPreReflowCaptures();
    }
    if (this.destroyed || !this.isCurrentLocationOperation(restoreGeneration)) return false;
    if (!outcome.displayed) {
      throw new ReaderMessageError(
        { key: 'reader.error.epubStartupDisplayFailed' },
        'EPUB startup display did not complete.',
      );
    }
    await this.finishInitialOpen(restoreGeneration);
    return !this.destroyed && this.isCurrentLocationOperation(restoreGeneration)
      ? outcome.restoredSaved
      : false;
  }

  private reportLocation(
    location: Location,
    origin: ReaderLocationOrigin,
    returnTarget: ReaderLinkReturnTarget | null = null,
  ): void {
    if (origin !== 'search' && origin !== 'restore') {
      // The reader moved on from the search hit (page turn, jump, link, return).
      this.searchAnchorCfi = null;
    }
    if (!this.onLocation) return;
    const start = location.start;
    const {
      sections,
      linearSections,
      indexes,
      linearIndexes,
      linearSectionOrder,
      sectionPositions,
      hrefs,
    } = this.getSpine();
    const linearSectionCount = Math.max(1, linearSections.length);
    const matchedHref = indexes.has(start.href)
      ? start.href
      : (matchSpineHref(start.href, hrefs) ?? start.href);
    const fullSectionIndex = indexes.get(matchedHref) ?? 0;
    const indexedSection = sections[start.index];
    const currentSection =
      indexedSection && this.matchesSpineHref(start.href, indexedSection.href)
        ? indexedSection
        : sections[fullSectionIndex];
    const linearIndex =
      (currentSection ? linearSectionOrder.get(currentSection) : undefined) ??
      linearIndexes.get(matchedHref);
    const divisor = this.activeSpreadDivisor(location);
    const pageCount = Math.max(1, Math.ceil(start.displayed.total / divisor));
    const pageIndex = this.pageIndex(
      start.displayed.page,
      pageCount,
      divisor,
      start.href,
      start.index,
    );
    let sectionProgress: number;
    let atSectionEnd: boolean;
    if (this.isScrolledFlow()) {
      const container = this.bindEpubContainer();
      const pageHeight = container ? this.resolveScrolledPageHeight(container) : 0;
      const geometry =
        container && pageHeight > 0
          ? this.resolveScrolledSectionGeometry(container, start.href, start.index)
          : null;
      if (container && pageHeight > 0 && geometry && geometry.sectionHeight > 0) {
        const relativeScrollTop = Math.max(0, container.scrollTop - geometry.viewTop);
        const maxScrollable = Math.max(0, geometry.sectionHeight - pageHeight);
        if (maxScrollable <= 1) {
          sectionProgress = 0;
          atSectionEnd = true;
        } else {
          atSectionEnd = relativeScrollTop >= maxScrollable - 1;
          sectionProgress = atSectionEnd
            ? 1
            : Math.min(1, Math.max(0, relativeScrollTop / maxScrollable));
        }
      } else {
        sectionProgress = pageIndex / pageCount;
        atSectionEnd = pageIndex >= pageCount - 1;
      }
    } else {
      sectionProgress = pageIndex / pageCount;
      atSectionEnd =
        pageIndex >= pageCount - 1 ||
        (location.end?.index === start.index &&
          start.displayed.total > 0 &&
          (location.end.displayed?.page ?? 0) >= start.displayed.total);
    }
    const atLinearEnd =
      linearIndex !== undefined &&
      linearSections.length > 0 &&
      linearIndex === linearSections.length - 1 &&
      atSectionEnd;
    let effectiveLinearIndex = linearIndex ?? 0;
    if (linearIndex === undefined) {
      const currentPosition =
        (currentSection ? sectionPositions.get(currentSection) : undefined) ?? fullSectionIndex;
      let precedingLinearCount = 0;
      for (const candidate of linearSections) {
        const candidatePosition = sectionPositions.get(candidate) ?? candidate.index;
        if (candidatePosition < currentPosition) {
          precedingLinearCount += 1;
        }
      }
      effectiveLinearIndex = Math.min(linearSectionCount - 1, precedingLinearCount);
    }
    const semanticPercentage = atLinearEnd
      ? 1
      : (effectiveLinearIndex + sectionProgress) / linearSectionCount;
    const direction = this.getDirection();
    const axis = this.getAxis();
    const cfi =
      origin === 'page' && direction === 'ltr' && axis === 'horizontal' && !this.isScrolledFlow()
        ? this.resolveTurnedPageCfi(start, pageIndex)
        : start.cfi;
    const passedAnchors = this.resolvePassedAnchors(location, matchedHref);
    const reported: ReaderLocation = {
      ...start,
      cfi,
      percentage: semanticPercentage,
      spineIndex: start.index,
      pageIndex,
      pageCount,
      atLinearEnd,
      xpath: this.cfiToXPath(cfi, start.index),
      direction,
      axis,
      ...(location.end?.cfi ? { endCfi: location.end.cfi } : {}),
      ...(passedAnchors !== undefined ? { passedAnchors } : {}),
    };
    if (returnTarget) {
      this.onLocation(reported, origin, returnTarget);
    } else {
      this.onLocation(reported, origin);
    }
  }

  private resolveTurnedPageCfi(start: Location['start'], pageIndex: number): string {
    const manager = this.getManager();
    const stride = manager?.layout?.delta ?? 0;
    const columnStart = pageIndex * stride;
    if (
      pageIndex === 0 ||
      stride <= 0 ||
      manager?.views?.length !== 1 ||
      !this.epubContainer ||
      Math.abs(this.epubContainer.scrollLeft - columnStart) > 1
    ) {
      return start.cfi;
    }
    const contents = this.getContentsForSection(start.href, start.index)[0];
    const doc = contents?.document;
    if (!contents || !doc?.body) return start.cfi;
    const range = this.resolveSingleCfiRange(start.cfi, contents)?.cloneRange();
    if (!range || range.startContainer.nodeType !== Node.TEXT_NODE) return start.cfi;
    const text = range.startContainer as Text;
    if (range.startOffset >= text.length) return start.cfi;
    range.setEnd(text, range.startOffset + 1);
    const { left, right } = range.getBoundingClientRect();
    if (right > columnStart && left < columnStart + stride) return start.cfi;
    const visible = this.resolvePageRanges(
      doc,
      doc.body,
      columnStart,
      columnStart + stride,
      true,
      'ltr',
      stride,
      'start',
    )?.start;
    if (!visible) return start.cfi;
    visible.collapse(true);
    return contents.cfiFromRange(visible) || start.cfi;
  }

  private getExplicitPackageDirection(): ReaderDirection | null {
    const bookWithMeta = this.book as typeof this.book & {
      packaging?: { metadata?: { direction?: string | null } };
      package?: { metadata?: { direction?: string | null } };
    };
    const packageRaw =
      bookWithMeta.packaging?.metadata?.direction ??
      bookWithMeta.package?.metadata?.direction ??
      null;
    if (typeof packageRaw === 'string') {
      const normalized = packageRaw.trim().toLowerCase();
      if (normalized === 'rtl') return 'rtl';
      if (normalized === 'ltr') return 'ltr';
    }
    const hasPackageMetadata =
      bookWithMeta.packaging?.metadata !== undefined ||
      bookWithMeta.package?.metadata !== undefined;
    if (!hasPackageMetadata) {
      const renditionWithSettings = this.rendition as
        | (Rendition & {
            settings?: { direction?: string | null };
            manager?: EpubManagerInternal;
          })
        | null;
      const fallbackRaw =
        renditionWithSettings?.settings?.direction ??
        renditionWithSettings?.manager?.settings?.direction ??
        null;
      if (typeof fallbackRaw === 'string' && fallbackRaw.trim().toLowerCase() === 'rtl') {
        return 'rtl';
      }
    }
    return null;
  }

  private contentAxis(contents?: Contents): ReaderAxis {
    if (contents?.document) {
      return isVerticalWritingMode(syncDocumentWritingMode(contents.document))
        ? 'vertical'
        : 'horizontal';
    }
    return this.getAxis();
  }

  getDirection(): ReaderDirection {
    const explicitPackageDir = this.getExplicitPackageDirection();
    if (explicitPackageDir) return explicitPackageDir;

    const renditionWithSettings = this.rendition as
      | (Rendition & {
          settings?: { direction?: string | null };
          manager?: EpubManagerInternal;
        })
      | null;
    if (
      renditionWithSettings?.settings?.direction?.trim().toLowerCase() === 'rtl' ||
      renditionWithSettings?.manager?.settings?.direction?.trim().toLowerCase() === 'rtl'
    ) {
      return 'rtl';
    }

    const activeContents = this.getActiveContents();
    let inspectedDocument = false;
    for (const contents of activeContents) {
      if (!contents?.document) continue;
      inspectedDocument = true;
      const explicitDocDir = readExplicitDocumentDirection(contents.document);
      if (explicitDocDir === 'ltr') return 'ltr';
      const mode = syncDocumentWritingMode(contents.document);
      if (isVerticalRlWritingMode(mode)) return 'rtl';
    }
    if (inspectedDocument) return 'ltr';

    const managerWritingMode = renditionWithSettings?.manager?.writingMode;
    if (managerWritingMode && isVerticalRlWritingMode(managerWritingMode)) {
      return 'rtl';
    }
    return 'ltr';
  }

  getAxis(): ReaderAxis {
    const activeContents = this.getActiveContents();
    let inspectedDocument = false;
    for (const contents of activeContents) {
      if (!contents?.document) continue;
      inspectedDocument = true;
      const mode = syncDocumentWritingMode(contents.document);
      if (isVerticalWritingMode(mode)) return 'vertical';
    }
    if (inspectedDocument) return 'horizontal';
    const manager = (this.rendition as (Rendition & { manager?: EpubManagerInternal }) | null)
      ?.manager;
    if (manager?.writingMode && isVerticalWritingMode(manager.writingMode)) {
      return 'vertical';
    }
    if (manager?.isPaginated && manager.settings?.axis === 'vertical') {
      return 'vertical';
    }
    return 'horizontal';
  }

  private clearPendingScrollReport(): void {
    this.pendingScrollReportCleanup?.();
    this.pendingScrollReportCleanup = null;
  }

  private scheduleScrolledLocationReport(container: HTMLElement, targetTop: number): void {
    this.clearPendingScrollReport();
    const rendition = this.rendition;
    if (!rendition) return;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      container.removeEventListener('scroll', onScroll);
      container.removeEventListener('scrollend', onScrollEnd);
      if (this.pendingScrollReportCleanup === cleanup) {
        this.pendingScrollReportCleanup = null;
      }
    };

    const report = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (this.destroyed || this.rendition !== rendition || !this.isScrolledFlow()) return;
      this.lockedScrollTop = container.scrollTop;
      void rendition.reportLocation?.();
    };

    const scheduleTimer = (delayMs: number) => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(report, delayMs);
    };

    const onScroll = () => {
      if (settled) return;
      this.lockedScrollTop = container.scrollTop;
      if (Math.abs(container.scrollTop - targetTop) < 1) {
        scheduleTimer(60);
      } else {
        scheduleTimer(150);
      }
    };

    const onScrollEnd = () => {
      report();
    };

    container.addEventListener('scroll', onScroll, { passive: true });
    container.addEventListener('scrollend', onScrollEnd, { once: true });
    this.pendingScrollReportCleanup = cleanup;
    scheduleTimer(160);
  }

  private scrollContinuousBy(
    action: ReaderContinuousScrollAction,
    options: { repeat?: boolean } = {},
  ): boolean {
    if (!this.isScrolledFlow()) return false;
    const container = this.bindEpubContainer();
    if (!container || container.clientHeight <= 0) return false;
    const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
    const currentTop = Math.min(maxTop, Math.max(0, container.scrollTop));
    const fontSize = this.appearance?.fontSize ?? defaultAppearance.fontSize;
    const lineHeight = this.appearance?.lineHeight ?? defaultAppearance.lineHeight;
    const lineStep = Math.max(40, Math.round(fontSize * lineHeight * 1.5));
    const pageStep = Math.max(120, Math.round(container.clientHeight * 0.85));
    let nextTop = currentTop;
    switch (action) {
      case 'scroll-line-down':
        nextTop = Math.min(maxTop, currentTop + lineStep);
        break;
      case 'scroll-line-up':
        nextTop = Math.max(0, currentTop - lineStep);
        break;
      case 'scroll-page-down':
        nextTop = Math.min(maxTop, currentTop + pageStep);
        break;
      case 'scroll-page-up':
        nextTop = Math.max(0, currentTop - pageStep);
        break;
      case 'scroll-start':
        nextTop = 0;
        break;
      case 'scroll-end':
        nextTop = maxTop;
        break;
    }
    if (Math.abs(nextTop - currentTop) < 1) return false;
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const behavior: ScrollBehavior = options.repeat || prefersReducedMotion ? 'auto' : 'smooth';
    if (typeof container.scrollTo === 'function') {
      try {
        container.scrollTo({ top: nextTop, left: container.scrollLeft, behavior });
      } catch {
        container.scrollTop = nextTop;
      }
    } else {
      container.scrollTop = nextTop;
    }
    this.lockedScrollTop = nextTop;
    this.userScrolledSinceRelocation = true;
    this.scheduleScrolledLocationReport(container, nextTop);
    return true;
  }

  scrollContinuous(
    action: ReaderContinuousScrollAction,
    options: { repeat?: boolean } = {},
  ): boolean {
    return this.scrollContinuousBy(action, options);
  }

  getScrollMetrics(): { scrollTop: number; viewportHeight: number } | null {
    const container = this.epubContainer ?? this.bindEpubContainer() ?? this.viewportTarget;
    if (!container) return null;
    const viewportHeight =
      container.clientHeight ||
      container.getBoundingClientRect?.().height ||
      this.appliedStageSize?.height ||
      this.viewportSize?.height ||
      0;
    const scrollTop = this.epubContainer ? this.epubContainer.scrollTop : container.scrollTop;
    return {
      scrollTop: Number.isFinite(scrollTop) ? scrollTop : 0,
      viewportHeight: Number.isFinite(viewportHeight) ? viewportHeight : 0,
    };
  }

  async next(): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    if (this.scrollContinuousBy('scroll-page-down')) return;
    await this.turnByDirection('next');
  }

  async previous(): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    if (this.scrollContinuousBy('scroll-page-up')) return;
    await this.turnByDirection('previous');
  }

  readingDirection(contents?: Contents): ReaderReadingDirection {
    const explicitPackageDir = this.getExplicitPackageDirection();
    if (explicitPackageDir === 'rtl') return 'rtl';

    const renditionWithSettings = this.rendition as
      | (Rendition & {
          settings?: { direction?: string | null };
          manager?: EpubManagerInternal;
        })
      | null;
    if (
      renditionWithSettings?.settings?.direction?.trim().toLowerCase() === 'rtl' ||
      renditionWithSettings?.manager?.settings?.direction?.trim().toLowerCase() === 'rtl'
    ) {
      return 'rtl';
    }

    const candidateContents = contents ?? this.getActiveContents()[0];
    const doc = candidateContents?.document;
    const explicitDocDir = readExplicitDocumentDirection(doc);
    if (explicitDocDir) return explicitDocDir;

    if (explicitPackageDir === 'ltr') return 'ltr';

    if (doc) {
      const mode = syncDocumentWritingMode(doc);
      return isVerticalRlWritingMode(mode) ? 'rtl' : 'ltr';
    }

    return this.getDirection();
  }

  tableOfContents(): TocItem[] {
    const { hrefs } = this.getSpine();
    const navPath = this.navigationBasePath();
    const mapItems = (items: EpubTocItem[]): TocItem[] =>
      items.map((item) => ({
        label: item.label,
        href: resolveTocHref(item.href, navPath, hrefs),
        children: mapItems(item.subitems ?? []),
      }));

    return mapItems(this.book.navigation?.toc ?? []);
  }

  resolveAnnotationLocation(cfi: string, savedHref?: string): ResolvedAnnotationLocation | null {
    const { sections, indexes, hrefs } = this.getSpine();
    if (sections.length === 0) return null;
    const sectionCount = Math.max(1, sections.length);

    if (savedHref?.trim()) {
      const resolvedHref = resolveDisplayHref(savedHref.trim(), this.navigationBasePath(), hrefs);
      const candidatePath = resolvedHref.split('#', 1)[0]?.trim() ?? '';
      const matched = indexes.has(candidatePath)
        ? candidatePath
        : (matchSpineHref(candidatePath, hrefs) ?? null);
      if (matched !== null) {
        const sectionPos = indexes.get(matched);
        const section = sectionPos !== undefined ? sections[sectionPos] : undefined;
        if (section && sectionPos !== undefined) {
          return {
            href: section.href,
            spineIndex: section.index,
            percentage: sectionPos / sectionCount,
          };
        }
      }
    }

    const spinePos = parseCfiSpineIndex(cfi);
    if (spinePos === null) return null;
    const section = sections.find((item) => item.index === spinePos) ?? sections[spinePos];
    if (!section) return null;
    const sectionPos = indexes.get(section.href) ?? spinePos;
    return {
      href: section.href,
      spineIndex: section.index,
      percentage: Math.max(0, Math.min(1, sectionPos / sectionCount)),
    };
  }

  spineHrefs(): string[] {
    return [...this.getSpine().spineHrefs];
  }

  updateHighlights(annotations: Array<{ cfi: string }>): void {
    const nextBySection = new Map<number, string[]>();
    const nextUnscoped: string[] = [];
    const seen = new Set<string>();
    for (const annotation of annotations) {
      const cfi = annotation.cfi.trim();
      if (!cfi || seen.has(cfi)) continue;
      seen.add(cfi);
      const sectionIndex = parseCfiSpineIndex(cfi);
      if (sectionIndex === null) {
        nextUnscoped.push(cfi);
        continue;
      }
      const bucket = nextBySection.get(sectionIndex);
      if (bucket) bucket.push(cfi);
      else nextBySection.set(sectionIndex, [cfi]);
    }

    const unscopedChanged = !sameStringList(this.unscopedHighlightCfis, nextUnscoped);
    const changedSections = new Set<number>();
    for (const [sectionIndex, prevList] of this.highlightsBySection) {
      const nextList = nextBySection.get(sectionIndex);
      if (!nextList || !sameStringList(prevList, nextList)) {
        changedSections.add(sectionIndex);
      }
    }
    for (const [sectionIndex, nextList] of nextBySection) {
      const prevList = this.highlightsBySection.get(sectionIndex);
      if (!prevList || !sameStringList(prevList, nextList)) {
        changedSections.add(sectionIndex);
      }
    }

    this.highlightsBySection = nextBySection;
    this.unscopedHighlightCfis = nextUnscoped;
    const hasHighlights =
      nextBySection.size > 0 || nextUnscoped.length > 0 || this.searchHighlight !== null;
    if (!hasHighlights) {
      this.highlightStyleKey = null;
    }
    if (!this.rendition) return;

    const palette = hasHighlights ? this.resolvePalette(this.appearance?.mode ?? 'light') : null;
    const styleKey = palette
      ? JSON.stringify({ highlight: palette.highlight, searchHighlight: palette.searchHighlight })
      : null;
    const styleChanged =
      styleKey !== null && this.highlightStyleKey !== null && this.highlightStyleKey !== styleKey;
    if (styleKey !== null) {
      this.highlightStyleKey = styleKey;
    }
    if (changedSections.size === 0 && !unscopedChanged && !styleChanged) return;

    this.collectActiveViews();
    for (const [view, state] of this.activeViews) {
      if (!this.isViewAlive(view)) {
        this.disposeHighlightView(view);
        continue;
      }
      const sectionChanged =
        unscopedChanged || (state.sectionIndex !== null && changedSections.has(state.sectionIndex));
      const viewHasHighlights =
        nextUnscoped.length > 0 ||
        (state.sectionIndex !== null &&
          (nextBySection.has(state.sectionIndex) ||
            this.searchHighlight?.sectionIndex === state.sectionIndex));
      if (sectionChanged) {
        this.syncViewHighlights(view, state, true);
      } else if (styleChanged && viewHasHighlights) {
        this.syncViewHighlights(view, state, false);
      }
    }
    this.syncHighlightUnderlayStacking();
  }

  setSearchHighlight(cfi: string | null): void {
    const trimmed = cfi?.trim() ?? '';
    const nextSectionIndex = trimmed ? parseCfiSpineIndex(trimmed) : null;
    const next =
      trimmed && nextSectionIndex !== null
        ? { cfi: trimmed, sectionIndex: nextSectionIndex }
        : null;
    const previous = this.searchHighlight;
    if (!next || (this.searchAnchorCfi !== null && this.searchAnchorCfi !== next.cfi)) {
      this.searchAnchorCfi = null;
    }
    if (previous?.cfi === next?.cfi && previous?.sectionIndex === next?.sectionIndex) {
      return;
    }

    const changedSections = new Set<number>();
    if (previous) changedSections.add(previous.sectionIndex);
    if (next) changedSections.add(next.sectionIndex);
    this.searchHighlight = next;
    if (
      this.highlightsBySection.size === 0 &&
      this.unscopedHighlightCfis.length === 0 &&
      next === null
    ) {
      this.highlightStyleKey = null;
    }
    if (!this.rendition || changedSections.size === 0) return;

    this.collectActiveViews();
    for (const [view, state] of this.activeViews) {
      if (!this.isViewAlive(view)) {
        this.disposeHighlightView(view);
        continue;
      }
      if (state.sectionIndex !== null && changedSections.has(state.sectionIndex)) {
        this.syncViewHighlights(view, state, true);
      }
    }
    this.syncHighlightUnderlayStacking();
  }

  getSearchHighlight(): string | null {
    return this.searchHighlight?.cfi ?? null;
  }

  getVisiblePassages(): ReaderSelection[] {
    if (!this.rendition) return [];
    const contentsList = this.getActiveContents();
    const passages: ReaderSelection[] = [];
    const seenCfis = new Set<string>();

    for (const contents of contentsList) {
      const doc = contents.document;
      if (!doc?.body) continue;
      const metrics = this.getViewportMetrics(contents);
      const pageRange = metrics === null ? this.resolveLocationRange(contents) : null;
      if (metrics === null && pageRange === null) continue;
      this.collectVisiblePassagesInContainer(
        doc.body,
        contents,
        metrics,
        pageRange,
        seenCfis,
        passages,
      );
    }

    if (passages.length > 0) return passages;
    return this.getFallbackPagePassages(contentsList);
  }

  clearTextSelection(): void {
    this.cancelPendingSelections();
    for (const contents of this.getActiveContents()) {
      try {
        contents.window.getSelection()?.removeAllRanges();
      } catch {
        // A contents document can unload while the selection is being cleared.
      }
    }
  }

  syncVisibleColumnLinks(): void {
    if (!this.rendition) return;
    for (const contents of this.getActiveContents()) {
      this.syncContentsVisibleColumnLinks(contents);
    }
  }

  invalidateContentLinks(contents?: Contents): void {
    if (contents) {
      this.invalidateSingleContentLinks(contents);
      if (!this.rendition || this.hardeningContents.has(contents)) return;
      if (this.contentReadiness.get(contents)?.awaitingExpansion) return;
      const activeContents = this.getActiveContents();
      if (activeContents.includes(contents) || activeContents.length === 0) {
        this.syncContentsVisibleColumnLinks(contents);
      }
      return;
    }

    const targets = new Set<Contents>([
      ...this.trackedContents,
      ...this.contentLinkStates.keys(),
      ...this.getActiveContents(),
    ]);
    for (const target of targets) {
      this.invalidateSingleContentLinks(target);
    }
    this.syncVisibleColumnLinks();
  }

  private isSectionRendered(sectionIndex: number): boolean {
    for (const [view, state] of this.activeViews) {
      if (this.isViewAlive(view) && state.sectionIndex === sectionIndex) {
        return true;
      }
    }
    for (const contents of this.getActiveContents()) {
      if ((contents as unknown as { sectionIndex?: number }).sectionIndex === sectionIndex) {
        return true;
      }
    }
    return false;
  }

  private unloadTemporarySection(section: SpineSection, wasLoaded: boolean): void {
    if (wasLoaded || this.isSectionRendered(section.index)) return;
    if (this.activeChapterSearch?.sectionIndex === section.index) {
      this.clearActiveChapterSearch();
    }
    section.unload();
  }

  private clearActiveChapterSearch(): void {
    const existing = this.activeChapterSearch;
    if (!existing) return;
    this.activeChapterSearch = null;
    existing.cleanup?.();
  }

  private canCacheChapterSearchSection(section: SpineSection, wasLoaded: boolean): boolean {
    return Boolean(section.document) && (wasLoaded || this.isSectionRendered(section.index));
  }

  private getReusableChapterSearchIndex(
    section: SpineSection,
    normalizedQuery: string,
  ): ChapterSearchMatchIndex | null {
    const cached = this.activeChapterSearch;
    if (!cached) return null;
    cached.drainMutations?.();
    if (this.activeChapterSearch !== cached || cached.mutated) {
      this.clearActiveChapterSearch();
      return null;
    }
    if (
      cached.query !== normalizedQuery ||
      cached.sectionIndex !== section.index ||
      cached.section !== section ||
      !section.document ||
      cached.document !== section.document
    ) {
      return null;
    }
    return cached.index;
  }

  private cacheActiveChapterSearchIndex(
    section: SpineSection,
    document: Document,
    normalizedQuery: string,
    index: ChapterSearchMatchIndex,
  ): void {
    this.clearActiveChapterSearch();
    const state: ActiveChapterSearchState = {
      query: normalizedQuery,
      sectionIndex: section.index,
      section,
      document,
      index,
      mutated: false,
      drainMutations: null,
      cleanup: null,
    };
    const observeTarget = document.documentElement ?? document.body;
    if (typeof MutationObserver === 'function' && observeTarget) {
      const handleRecords = (records: MutationRecord[]) => {
        if (
          shouldInvalidateChapterSearchFromMutations(
            document,
            records,
            this.syncingColumnLinksDepth,
          )
        ) {
          state.mutated = true;
          if (this.activeChapterSearch === state) {
            this.clearActiveChapterSearch();
          }
        }
      };
      const observer = new MutationObserver(handleRecords);
      observer.observe(observeTarget, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['class', 'hidden'],
      });
      state.drainMutations = () => {
        const pending = observer.takeRecords();
        if (pending.length > 0) {
          handleRecords(pending);
        }
      };
      state.cleanup = () => {
        observer.disconnect();
        state.drainMutations = null;
      };
    }
    this.activeChapterSearch = state;
  }

  private toStepSearchResult(
    section: SpineSection,
    match: { cfi: string; excerpt: string; segments?: ReaderSearchExcerptSegment[] | undefined },
  ): ReaderSearchResult {
    const fallbackSegments: ReaderSearchExcerptSegment[] = match.excerpt
      ? [{ text: match.excerpt, match: false }]
      : [];
    return {
      cfi: match.cfi,
      excerpt: match.excerpt,
      segments: match.segments ?? fallbackSegments,
      href: section.href,
      spineIndex: section.index,
    };
  }

  private runSpineTask<T>(
    externalSignal: AbortSignal | undefined,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (externalSignal?.aborted || this.destroyed) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }

    const previous = this.spineTaskChain;
    let releaseChain!: () => void;
    this.spineTaskChain = new Promise<void>((resolve) => {
      releaseChain = resolve;
    });

    // Race every wait against the caller's signal: an epub.js section load
    // can pend forever (its archive deferred has no rejection path when the
    // decompress/parse step fails), and the shared spine chain must still
    // be released on abort instead of wedging every later scan.
    const awaitWithAbort = async <T>(pending: Promise<T>): Promise<T> => {
      if (!externalSignal) return pending;
      let onAbort: (() => void) | null = null;
      try {
        return await Promise.race([
          pending,
          new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
            if (externalSignal.aborted) onAbort();
            else externalSignal.addEventListener('abort', onAbort, { once: true });
          }),
        ]);
      } finally {
        if (onAbort) externalSignal.removeEventListener('abort', onAbort);
      }
    };

    return (async () => {
      try {
        await awaitWithAbort(previous);
        if (externalSignal?.aborted || this.destroyed) {
          throw new DOMException('Aborted', 'AbortError');
        }
        return await awaitWithAbort(task(externalSignal ?? new AbortController().signal));
      } finally {
        releaseChain();
      }
    })();
  }

  private runSpineSearchTask<T>(
    externalSignal: AbortSignal | undefined,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (externalSignal?.aborted || this.destroyed) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }

    this.activeSearchAbort?.abort();
    const taskController = new AbortController();
    this.activeSearchAbort = taskController;
    const forwardAbort = () => taskController.abort();
    externalSignal?.addEventListener('abort', forwardAbort, { once: true });
    if (externalSignal?.aborted) forwardAbort();

    return this.runSpineTask(taskController.signal, task).finally(() => {
      externalSignal?.removeEventListener('abort', forwardAbort);
      if (this.activeSearchAbort === taskController) this.activeSearchAbort = null;
    });
  }

  private async scanSpineSectionMatches(
    section: SpineSection,
    normalizedQuery: string,
    request: (url: string) => Promise<Document>,
    signal: AbortSignal,
    limit: number,
    onHasMore?: (hasMore: boolean) => void,
    cursor?: ReaderSectionSearchCursor | null,
    onNextCursor?: (cursor: ReaderSectionSearchCursor | null) => void,
  ): Promise<ReaderSearchResult[]> {
    if (signal.aborted || this.destroyed) throw new DOMException('Aborted', 'AbortError');
    const wasLoaded = Boolean(section.contents);
    try {
      await section.load(request);
      if (signal.aborted || this.destroyed) throw new DOMException('Aborted', 'AbortError');
      if (!section.document) {
        onHasMore?.(false);
        return [];
      }
      const batch = searchSectionMatches(
        section.document,
        normalizedQuery,
        (range) => section.cfiFromRange(range),
        { limit, signal, includeSegments: true, cursor },
      );
      onHasMore?.(batch.hasMore);
      onNextCursor?.(batch.nextCursor);
      return batch.matches.map((match) => {
        const fallbackSegments: ReaderSearchExcerptSegment[] = match.excerpt
          ? [{ text: match.excerpt, match: false }]
          : [];
        return {
          cfi: match.cfi,
          excerpt: match.excerpt,
          segments: match.segments ?? fallbackSegments,
          href: section.href,
          spineIndex: section.index,
        };
      });
    } finally {
      this.unloadTemporarySection(section, wasLoaded);
    }
  }

  /**
   * Counts the words in one spine section, loading it temporarily like search
   * does. Resolves null when the section cannot be read.
   */
  async countSectionWords(spineIndex: number, signal?: AbortSignal): Promise<number | null> {
    return this.runSpineTask(signal, async (taskSignal) => {
      if (this.destroyed || taskSignal.aborted) return null;
      try {
        this.assertSpineSanitizerReady();
        const { sections } = this.getSpine();
        const section =
          sections.find((candidate) => candidate.index === spineIndex) ?? sections[spineIndex];
        if (!section) return null;
        const request = this.book.load.bind(this.book) as (url: string) => Promise<Document>;
        const wasLoaded = Boolean(section.contents);
        try {
          await section.load(request);
          if (this.destroyed || taskSignal.aborted) return null;
          return countWords(section.document?.body?.textContent ?? '');
        } finally {
          this.unloadTemporarySection(section, wasLoaded);
        }
      } catch {
        return null;
      }
    }).catch(() => null);
  }

  async streamSearch(
    query: string,
    options: ReaderStreamSearchOptions = {},
  ): Promise<ReaderSearchProgress> {
    const { signal, limit = MAX_READER_SEARCH_RESULTS, onProgress } = options;
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const normalizedQuery = normalizeReaderSearchQuery(query);
    if (!normalizedQuery || !(limit > 0)) {
      return {
        results: [],
        scannedChapters: 0,
        totalChapters: 0,
        truncated: false,
        limit: Math.max(0, limit),
        nextCursor: null,
      };
    }
    this.assertSpineSanitizerReady();

    return this.runSpineSearchTask(signal, async (taskSignal) => {
      const results: ReaderSearchResult[] = [];
      const { sections } = this.getSpine();
      const totalChapters = sections.length;
      const request = this.book.load.bind(this.book) as (url: string) => Promise<Document>;
      const requestedCursor = options.cursor;
      const cursor =
        requestedCursor?.query === normalizedQuery &&
        Number.isInteger(requestedCursor.sectionIndex) &&
        requestedCursor.sectionIndex >= 0 &&
        requestedCursor.sectionIndex < sections.length
          ? requestedCursor
          : null;
      const startSection = cursor?.sectionIndex ?? 0;
      let scannedChapters = 0;
      let nextCursor: ReaderSearchCursor | null = null;

      for (let sectionIdx = startSection; sectionIdx < sections.length; sectionIdx += 1) {
        if (taskSignal.aborted) throw new DOMException('Aborted', 'AbortError');
        const section = sections[sectionIdx]!;
        const remaining = limit - results.length;
        if (remaining <= 0) {
          const probe = await this.scanSpineSectionMatches(
            section,
            normalizedQuery,
            request,
            taskSignal,
            1,
          );
          scannedChapters += 1;
          if (probe.length > 0) {
            nextCursor = { query: normalizedQuery, sectionIndex: sectionIdx, sectionCursor: null };
            onProgress?.({
              results: [...results],
              scannedChapters,
              totalChapters,
              truncated: true,
              limit,
              nextCursor,
            });
            break;
          }
          onProgress?.({
            results: [...results],
            scannedChapters,
            totalChapters,
            truncated: false,
            limit,
            nextCursor: null,
          });
          continue;
        }

        let sectionHasMore = false;
        let nextSectionCursor: ReaderSectionSearchCursor | null = null;
        const chapterMatches = await this.scanSpineSectionMatches(
          section,
          normalizedQuery,
          request,
          taskSignal,
          remaining,
          (hasMore) => {
            sectionHasMore = hasMore;
          },
          sectionIdx === startSection ? cursor?.sectionCursor : null,
          (sectionCursor) => {
            nextSectionCursor = sectionCursor;
          },
        );
        scannedChapters += 1;
        results.push(...chapterMatches);

        if (results.length >= limit && sectionHasMore) {
          nextCursor = {
            query: normalizedQuery,
            sectionIndex: sectionIdx,
            sectionCursor: nextSectionCursor,
          };
          onProgress?.({
            results: [...results],
            scannedChapters,
            totalChapters,
            truncated: true,
            limit,
            nextCursor,
          });
          break;
        }

        onProgress?.({
          results: [...results],
          scannedChapters,
          totalChapters,
          truncated: false,
          limit,
          nextCursor: null,
        });
      }

      return {
        results,
        scannedChapters,
        totalChapters,
        truncated: nextCursor !== null,
        limit,
        nextCursor,
      };
    });
  }

  async stepSearch(
    query: string,
    options: ReaderStepSearchOptions = {},
  ): Promise<ReaderSearchStepOutcome> {
    const { direction = 'next', inclusive = false, signal } = options;
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const normalizedQuery = normalizeReaderSearchQuery(query);
    if (!normalizedQuery) {
      this.clearActiveChapterSearch();
      return {
        match: null,
        wrapped: false,
        chapterMatchIndex: -1,
        chapterMatchCount: 0,
        scannedChapters: 0,
        totalChapters: 0,
      };
    }
    this.assertSpineSanitizerReady();

    return this.runSpineSearchTask(signal, async (taskSignal) => {
      if (this.activeChapterSearch && this.activeChapterSearch.query !== normalizedQuery) {
        this.clearActiveChapterSearch();
      }

      const { sections } = this.getSpine();
      const totalChapters = sections.length;
      if (totalChapters === 0) {
        this.clearActiveChapterSearch();
        return {
          match: null,
          wrapped: false,
          chapterMatchIndex: -1,
          chapterMatchCount: 0,
          scannedChapters: 0,
          totalChapters: 0,
        };
      }

      const rawPivot =
        options.pivotCfi !== undefined
          ? options.pivotCfi
          : (this.current?.start.cfi ?? this.rendition?.location?.start.cfi ?? null);
      const pivotCfi = rawPivot?.trim() || null;
      const pivotSectionIndex = pivotCfi ? parseCfiSpineIndex(pivotCfi) : null;

      let startPos =
        pivotSectionIndex !== null
          ? sections.findIndex((section) => section.index === pivotSectionIndex)
          : -1;
      let pivotBelongsToStart = startPos >= 0 || (pivotCfi !== null && pivotSectionIndex === null);
      if (startPos < 0 && this.current?.start) {
        startPos = sections.findIndex((section) => section.index === this.current!.start.index);
        pivotBelongsToStart = false;
      }
      if (startPos < 0) {
        startPos = direction === 'next' ? 0 : totalChapters - 1;
      }

      const request = this.book.load.bind(this.book) as (url: string) => Promise<Document>;
      let scannedChapters = 0;

      const pivotSection = sections[startPos]!;
      if (
        this.activeChapterSearch &&
        this.activeChapterSearch.sectionIndex !== pivotSection.index
      ) {
        this.clearActiveChapterSearch();
      }

      let pivotWrapFallback: ChapterSearchStepSelection | null = null;
      const reusedPivotIndex = this.getReusableChapterSearchIndex(pivotSection, normalizedQuery);
      if (reusedPivotIndex) {
        scannedChapters += 1;
        const initialCandidate = reusedPivotIndex.selectStepMatch(
          pivotBelongsToStart ? pivotCfi : null,
          direction,
          inclusive,
          taskSignal,
        );
        if (initialCandidate) {
          return {
            match: this.toStepSearchResult(pivotSection, initialCandidate.match),
            wrapped: false,
            chapterMatchIndex: initialCandidate.index,
            chapterMatchCount: initialCandidate.total,
            scannedChapters,
            totalChapters,
          };
        }
        const pivotCount = reusedPivotIndex.getMatchCount();
        if (pivotCount > 0) {
          const wrapIdx = direction === 'next' ? 0 : pivotCount - 1;
          pivotWrapFallback = reusedPivotIndex.materializeMatchAt(wrapIdx, direction, taskSignal);
        }
      } else {
        this.clearActiveChapterSearch();
        const pivotWasLoaded = Boolean(pivotSection.contents);
        try {
          await pivotSection.load(request);
          if (taskSignal.aborted || this.destroyed) {
            throw new DOMException('Aborted', 'AbortError');
          }
          const pivotDoc = pivotSection.document;
          const pivotIndex = pivotDoc
            ? createChapterSearchMatchIndex(
                pivotDoc,
                normalizedQuery,
                (range) => pivotSection.cfiFromRange(range),
                taskSignal,
              )
            : null;
          scannedChapters += 1;

          const initialCandidate =
            pivotIndex?.selectStepMatch(
              pivotBelongsToStart ? pivotCfi : null,
              direction,
              inclusive,
              taskSignal,
            ) ?? null;
          if (initialCandidate && pivotDoc && pivotIndex) {
            if (this.canCacheChapterSearchSection(pivotSection, pivotWasLoaded)) {
              this.cacheActiveChapterSearchIndex(
                pivotSection,
                pivotDoc,
                normalizedQuery,
                pivotIndex,
              );
            }
            return {
              match: this.toStepSearchResult(pivotSection, initialCandidate.match),
              wrapped: false,
              chapterMatchIndex: initialCandidate.index,
              chapterMatchCount: initialCandidate.total,
              scannedChapters,
              totalChapters,
            };
          }

          if (pivotDoc && pivotIndex && pivotIndex.getMatchCount() > 0) {
            const wrapIdx = direction === 'next' ? 0 : pivotIndex.getMatchCount() - 1;
            pivotWrapFallback = pivotIndex.materializeMatchAt(wrapIdx, direction, taskSignal);
            if (this.canCacheChapterSearchSection(pivotSection, pivotWasLoaded)) {
              this.cacheActiveChapterSearchIndex(
                pivotSection,
                pivotDoc,
                normalizedQuery,
                pivotIndex,
              );
            }
          }
        } finally {
          this.unloadTemporarySection(pivotSection, pivotWasLoaded);
        }
      }

      for (let offset = 1; offset < totalChapters; offset += 1) {
        if (taskSignal.aborted) throw new DOMException('Aborted', 'AbortError');
        const nextPos =
          direction === 'next'
            ? (startPos + offset) % totalChapters
            : (startPos - offset + totalChapters) % totalChapters;
        const wrapped =
          direction === 'next' ? startPos + offset >= totalChapters : startPos - offset < 0;
        const section = sections[nextPos]!;
        const wasLoaded = Boolean(section.contents);
        try {
          await section.load(request);
          if (taskSignal.aborted || this.destroyed) {
            throw new DOMException('Aborted', 'AbortError');
          }
          scannedChapters += 1;
          const doc = section.document;
          if (!doc) continue;
          const chapterIndex = createChapterSearchMatchIndex(
            doc,
            normalizedQuery,
            (range) => section.cfiFromRange(range),
            taskSignal,
          );
          const count = chapterIndex.getMatchCount();
          if (count === 0) continue;
          const chosenIndex = direction === 'next' ? 0 : count - 1;
          const chosen = chapterIndex.materializeMatchAt(chosenIndex, direction, taskSignal);
          if (!chosen) continue;

          if (this.canCacheChapterSearchSection(section, wasLoaded)) {
            this.cacheActiveChapterSearchIndex(section, doc, normalizedQuery, chapterIndex);
          } else {
            this.clearActiveChapterSearch();
          }
          return {
            match: this.toStepSearchResult(section, chosen.match),
            wrapped,
            chapterMatchIndex: chosen.index,
            chapterMatchCount: chosen.total,
            scannedChapters,
            totalChapters,
          };
        } finally {
          this.unloadTemporarySection(section, wasLoaded);
        }
      }

      if (pivotWrapFallback) {
        return {
          match: this.toStepSearchResult(pivotSection, pivotWrapFallback.match),
          wrapped: true,
          chapterMatchIndex: pivotWrapFallback.index,
          chapterMatchCount: pivotWrapFallback.total,
          scannedChapters,
          totalChapters,
        };
      }

      this.clearActiveChapterSearch();
      return {
        match: null,
        wrapped: false,
        chapterMatchIndex: -1,
        chapterMatchCount: 0,
        scannedChapters,
        totalChapters,
      };
    });
  }

  async search(
    query: string,
    signal?: AbortSignal,
    limit = MAX_READER_SEARCH_RESULTS,
  ): Promise<ReaderSearchResult[]> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const normalizedQuery = normalizeReaderSearchQuery(query);
    if (!normalizedQuery || !(limit > 0)) return [];
    this.assertSpineSanitizerReady();

    return this.runSpineSearchTask(signal, async (taskSignal) => {
      const results: ReaderSearchResult[] = [];
      const { sections } = this.getSpine();
      const request = this.book.load.bind(this.book) as (url: string) => Promise<Document>;

      for (const section of sections) {
        if (taskSignal.aborted) throw new DOMException('Aborted', 'AbortError');
        const remaining = limit - results.length;
        if (remaining <= 0) break;
        const chapterMatches = await this.scanSpineSectionMatches(
          section,
          normalizedQuery,
          request,
          taskSignal,
          remaining,
        );
        for (const match of chapterMatches) {
          results.push(match);
          if (results.length >= limit) return results;
        }
      }
      return results;
    });
  }

  wasLastDisplayAborted(): boolean {
    return this.lastDisplayAborted;
  }

  private markDisplayAborted(requestId?: number): void {
    if (requestId !== undefined && requestId === this.lastDisplayRequestId) {
      this.lastDisplayAborted = true;
    }
  }

  hasPendingNavigation(origin?: Exclude<ReaderLocationOrigin, 'restore'>): boolean {
    const hasPendingLink =
      this.pendingLinkOperation !== null &&
      this.isCurrentLocationOperation(this.pendingLinkOperation.generation);
    const hasActiveJump =
      this.activeJump !== null && this.isCurrentLocationOperation(this.activeJump.generation);
    const hasPendingJumpOp =
      this.pendingJumpOperation !== null &&
      this.isCurrentLocationOperation(this.pendingJumpOperation.generation);
    if (!origin) {
      return (
        this.pendingNavigations.some((operation) => !operation.aborted) ||
        hasPendingLink ||
        hasActiveJump ||
        hasPendingJumpOp
      );
    }
    if (origin === 'link') {
      return (
        hasPendingLink ||
        this.pendingNavigations.some(
          (operation) => !operation.aborted && operation.origin === 'link',
        )
      );
    }
    if (origin === 'jump') {
      return (
        (hasActiveJump && this.activeJump!.suppressIntermediate) ||
        (hasPendingJumpOp && this.pendingJumpOperation!.origin === 'jump') ||
        this.pendingNavigations.some(
          (operation) => !operation.aborted && operation.origin === 'jump',
        )
      );
    }
    return this.pendingNavigations.some(
      (operation) => !operation.aborted && operation.origin === origin,
    );
  }

  async display(href: string, origin: 'jump' | 'return' | 'search' = 'jump'): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    const displayRequestId = ++this.lastDisplayRequestId;
    this.lastDisplayAborted = false;
    const target = this.resolveDisplayTarget(href);
    const activeLocation =
      this.current ?? this.rendition.location ?? this.readCurrentRenditionLocation() ?? null;
    const activeStart = activeLocation?.start ?? null;
    const activeDivisor = activeLocation ? this.activeSpreadDivisor(activeLocation) : 1;
    const activePageCount = activeStart
      ? Math.max(1, Math.ceil(activeStart.displayed.total / activeDivisor))
      : 1;
    const sameFirstPageJump =
      origin === 'jump' &&
      !this.hasPendingNavigation() &&
      !target.includes('#') &&
      activeStart !== null &&
      activeStart.href === target &&
      this.pageIndex(activeStart.displayed.page, activePageCount, activeDivisor) === 0;
    if (sameFirstPageJump) {
      const priorLocation = this.snapshotTargetLocation();
      const restoreGeneration = this.beginRestoreOperation();
      try {
        const completed = await this.runTargetOperation(
          restoreGeneration,
          priorLocation,
          true,
          () => this.displayAtGeneration(target, restoreGeneration),
        );
        if (!completed) {
          this.markDisplayAborted(displayRequestId);
        }
        return;
      } catch (error) {
        if (this.spineSanitizerError) throw this.spineSanitizerError;
        if (
          isAbortedViewDisplayError(error) ||
          (error instanceof DOMException && error.name === 'AbortError')
        ) {
          this.markDisplayAborted(displayRequestId);
        }
        throw error;
      }
    }
    await this.navigateToTarget(target, true, origin, null, displayRequestId);
  }

  async displayCfi(cfi: string, origin: 'jump' | 'return' | 'search' = 'jump'): Promise<boolean> {
    const displayRequestId = ++this.lastDisplayRequestId;
    if (!this.rendition) {
      this.lastDisplayAborted = true;
      return false;
    }
    this.lastDisplayAborted = false;
    const currentCfi =
      this.current?.start.cfi ??
      this.rendition.location?.start.cfi ??
      this.readCurrentRenditionLocation()?.start.cfi ??
      null;
    if (
      origin !== 'return' &&
      origin !== 'search' &&
      !this.hasPendingUserNavigation() &&
      cfi === currentCfi
    ) {
      const priorLocation = this.snapshotTargetLocation();
      const restoreGeneration = this.beginRestoreOperation();
      try {
        const completed = await this.runTargetOperation(
          restoreGeneration,
          priorLocation,
          true,
          () => this.displayAtGeneration(cfi, restoreGeneration),
        );
        if (!completed) this.markDisplayAborted(displayRequestId);
        return completed;
      } catch (error) {
        if (this.spineSanitizerError) throw this.spineSanitizerError;
        if (
          isAbortedViewDisplayError(error) ||
          (error instanceof DOMException && error.name === 'AbortError') ||
          !this.isCurrentLocationOperation(restoreGeneration)
        ) {
          this.markDisplayAborted(displayRequestId);
        }
        return false;
      }
    }
    if (origin !== 'search') {
      return this.navigateToTarget(cfi, false, origin, cfi, displayRequestId);
    }
    this.searchAnchorCfi = null;
    const displayed = await this.navigateToTarget(cfi, false, origin, cfi, displayRequestId);
    if (!displayed || displayRequestId !== this.lastDisplayRequestId) return displayed;
    this.searchAnchorCfi = cfi;
    if (!this.isDisplayedTargetVisible(cfi)) {
      // epub.js measured the hit before the chapter finished laying out (fonts, images),
      // so the column maths picked a neighbouring page. Display it once more on the
      // settled layout.
      const retried = await this.navigateToTarget(cfi, false, origin, cfi, displayRequestId);
      if (retried && displayRequestId === this.lastDisplayRequestId) {
        this.searchAnchorCfi = cfi;
      }
    }
    return displayed;
  }

  /**
   * Whether a target CFI lies within the rendered page range. Unknown ranges count as
   * visible so callers never loop on a location epub.js cannot describe.
   */
  private isDisplayedTargetVisible(cfi: string): boolean {
    const live = this.readCurrentRenditionLocation() ?? this.current;
    const startCfi = live?.start?.cfi;
    const endCfi = live?.end?.cfi;
    if (!startCfi || !endCfi) return true;
    const fromStart = compareSearchCfis(startCfi, cfi);
    const toEnd = compareSearchCfis(cfi, endCfi);
    if (fromStart === null || toEnd === null) return true;
    return fromStart <= 0 && toEnd <= 0;
  }

  async focusLinkReturnTarget(
    target: ReaderLinkReturnTarget,
    canFocus: () => boolean = () => true,
  ): Promise<boolean> {
    if (!this.rendition || !canFocus()) return false;
    const generation = this.locationGeneration;
    const canonicalReturnHref = this.canonicalizeLocationHref(target.href);
    const prioritizedContents = () =>
      Array.from(
        new Set([
          ...this.getContentsForSection(canonicalReturnHref),
          ...this.getRenderedContents(),
        ]),
      );
    let contentsList = prioritizedContents();

    for (const contents of contentsList) {
      const doc = contents.document;
      if (!doc) continue;
      const origin = this.findReturnLinkElement(contents, target);
      if (!origin) continue;
      const metrics = this.getViewportMetrics(contents);
      if (metrics && !this.isElementVisibleInViewport(origin, contents, metrics)) {
        const cfi = target.linkCfi ?? this.cfiForElement(origin, contents);
        if (cfi && this.rendition) {
          try {
            await this.runDisplayOperation(async () => {
              const prevEnqueuing = this.enqueuingAwaitedDisplay;
              this.enqueuingAwaitedDisplay = true;
              let displayed: Promise<unknown>;
              try {
                displayed = this.rendition!.display(cfi);
              } finally {
                this.enqueuingAwaitedDisplay = prevEnqueuing;
              }
              await displayed;
            });
          } catch {
            // Keep current page if fine-grained anchor CFI alignment fails.
          }
          if (!this.isCurrentLocationOperation(generation) || !canFocus()) return false;
          contentsList = prioritizedContents();
          for (const nextContents of contentsList) {
            if (!nextContents.document) continue;
            const reacquiredOrigin = this.findReturnLinkElement(nextContents, target);
            if (!reacquiredOrigin?.isConnected) continue;
            if (!canFocus()) return false;
            if (this.focusContentElement(reacquiredOrigin, nextContents)) {
              return true;
            }
          }
          break;
        }
      }
      if (!canFocus()) return false;
      if (origin.isConnected && this.focusContentElement(origin, contents)) {
        return true;
      }
    }

    if (!canFocus()) return false;
    contentsList = prioritizedContents();
    for (const contents of contentsList) {
      const body = contents.document?.body;
      if (body) {
        if (!canFocus()) return false;
        this.focusContentElement(body, contents);
        break;
      }
    }
    return false;
  }

  displayServerLocation(xpath: string): Promise<boolean> {
    const priorLocation = this.snapshotTargetLocation();
    const generation = this.beginRestoreOperation();
    return this.runTargetOperation(generation, priorLocation, true, async () => {
      const restored = await this.displayXPath(xpath, generation);
      if (restored) this.syncImmediateRestoreLocation(generation);
      return restored;
    });
  }

  displayServerPercentage(percentage: number): Promise<boolean> {
    const priorLocation = this.snapshotTargetLocation();
    const generation = this.beginRestoreOperation();
    return this.runTargetOperation(generation, priorLocation, true, async () => {
      const restored = await this.displayPercentage(percentage, generation);
      if (restored) this.syncImmediateRestoreLocation(generation);
      return restored;
    });
  }

  /**
   * @param options.retryOnResize Retry when the reader is resized mid-jump instead of giving
   *   up. Used for typed Go to entries, where submitting closes the on-screen keyboard and
   *   resizes the reader while the jump lands. Scrubber jumps keep the resized position.
   */
  async jumpToPercentage(
    percentage: number,
    options: { retryOnResize?: boolean } = {},
  ): Promise<boolean> {
    if (!this.rendition || !Number.isFinite(percentage)) return false;
    const unsettledJumpStart =
      this.pendingNavigations[0] &&
      !this.pendingNavigations[0].aborted &&
      this.pendingNavigations[0].origin === 'jump'
        ? this.pendingNavigations[0].initialStart
        : null;
    const inheritedReturnTarget =
      this.pendingJumpOperation?.origin === 'jump'
        ? this.pendingJumpOperation.returnTarget
        : (this.activeJump?.returnTarget ?? unsettledJumpStart);
    const start =
      this.readCurrentRenditionLocation()?.start ??
      this.current?.start ??
      this.rendition.location?.start ??
      null;
    const jumpTarget =
      inheritedReturnTarget ?? (start ? { cfi: start.cfi, href: start.href } : null);
    return this.runJumpWithResizeRetry(options.retryOnResize === true, async () => {
      const generation = this.beginJumpOperation();
      try {
        return {
          generation,
          landed: await this.displayPercentage(percentage, generation, jumpTarget),
        };
      } finally {
        this.clearActiveJump(generation);
        this.flushPendingViewportResize();
      }
    });
  }

  /**
   * Runs a Go to jump once, or, with retryOnResize, again on the settled layout when the
   * reader was resized mid-jump (typed entries: submitting closes the on-screen keyboard).
   * Stops as soon as another navigation takes over.
   */
  private async runJumpWithResizeRetry(
    retryOnResize: boolean,
    attemptJump: () => Promise<{ landed: boolean; generation: number }>,
  ): Promise<boolean> {
    const attempts = retryOnResize ? MAX_RESIZE_DISPLAY_ATTEMPTS : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const viewportBefore = this.viewportSize;
      const resizeRevisionBefore = this.resizeRevision;
      const { landed, generation } = await attemptJump();
      if (landed) return true;
      const resizedMidJump =
        this.viewportSize !== viewportBefore || this.resizeRevision !== resizeRevisionBefore;
      if (!resizedMidJump || !this.isCurrentLocationOperation(generation)) return false;
    }
    return false;
  }

  /** @param options.retryOnResize See {@link jumpToPercentage}. */
  async jumpToPage(
    pageNumber: number,
    options: { retryOnResize?: boolean } = {},
  ): Promise<boolean> {
    if (!this.rendition || !Number.isFinite(pageNumber) || pageNumber < 1) return false;
    const unsettledJumpStart =
      this.pendingNavigations[0] &&
      !this.pendingNavigations[0].aborted &&
      this.pendingNavigations[0].origin === 'jump'
        ? this.pendingNavigations[0].initialStart
        : null;
    const inheritedReturnTarget =
      this.pendingJumpOperation?.origin === 'jump'
        ? this.pendingJumpOperation.returnTarget
        : (this.activeJump?.returnTarget ?? unsettledJumpStart);
    const start =
      this.readCurrentRenditionLocation()?.start ??
      this.current?.start ??
      this.rendition.location?.start ??
      null;
    const jumpTarget =
      inheritedReturnTarget ?? (start ? { cfi: start.cfi, href: start.href } : null);
    return this.runJumpWithResizeRetry(options.retryOnResize === true, async () => {
      const generation = this.beginJumpOperation();
      return {
        generation,
        landed: await this.jumpToPageAttempt(pageNumber, generation, start, jumpTarget),
      };
    });
  }

  private async jumpToPageAttempt(
    pageNumber: number,
    generation: number,
    start: { cfi: string; href: string } | null,
    jumpTarget: ReaderLinkReturnTarget | null,
  ): Promise<boolean> {
    const initialViewport = this.viewportSize;
    const initialResizeRevision = this.resizeRevision;
    this.activeJump = {
      generation,
      resizeRevision: initialResizeRevision,
      targetHref: start?.href ?? null,
      returnTarget: jumpTarget,
      suppressIntermediate: true,
    };
    try {
      const currentLocation = await this.readRenderedLocation();
      if (
        !this.isCurrentLocationOperation(generation) ||
        this.viewportSize !== initialViewport ||
        this.resizeRevision !== initialResizeRevision
      ) {
        return false;
      }
      const currentPosition = currentLocation?.start
        ? this.locationPagePosition(currentLocation)
        : { pageIndex: 0, pageCount: 1 };
      const totalPages = currentPosition.pageCount;
      const currentPageIndex = currentPosition.pageIndex;
      const targetPageIndex = Math.max(0, Math.min(totalPages - 1, Math.floor(pageNumber) - 1));
      if (targetPageIndex === currentPageIndex) return true;
      const expectedHref = currentLocation?.start?.href ?? start?.href ?? null;
      if (
        !(await this.moveToSectionPage(
          targetPageIndex,
          totalPages,
          generation,
          expectedHref,
          jumpTarget,
        ))
      ) {
        return false;
      }
      return (
        this.isCurrentLocationOperation(generation) &&
        this.viewportSize === initialViewport &&
        this.resizeRevision === initialResizeRevision
      );
    } catch {
      this.clearPendingJump(generation);
      return false;
    } finally {
      this.clearActiveJump(generation);
      this.flushPendingViewportResize();
    }
  }

  hasPendingUserNavigation(): boolean {
    return (
      this.pendingNavigations.some((operation) => !operation.aborted) ||
      (this.pendingLinkOperation !== null &&
        this.isCurrentLocationOperation(this.pendingLinkOperation.generation)) ||
      (this.activeJump !== null &&
        this.activeJump.suppressIntermediate &&
        this.isCurrentLocationOperation(this.activeJump.generation)) ||
      (this.pendingJumpOperation !== null &&
        this.pendingJumpOperation.origin === 'jump' &&
        this.isCurrentLocationOperation(this.pendingJumpOperation.generation))
    );
  }

  applyAppearance(value: Appearance): void {
    const previous = this.appearance;
    const flowChanged = previous !== null && previous.flow !== value.flow;
    if (flowChanged) {
      this.flushPendingNavigation(false);
    }
    this.appearance = { ...value };
    const rendition = this.rendition;
    if (!rendition) return;
    const palette = this.resolvePalette(value.mode);
    const nextThemeKey = JSON.stringify({
      mode: value.mode,
      background: palette.background,
      text: palette.text,
      link: palette.link,
      border: palette.border,
      selection: palette.selection,
      focusOuter: palette.focusOuter,
      focusInner: palette.focusInner,
      calloutTint: palette.calloutTint,
      highlight: palette.highlight,
      searchHighlight: palette.searchHighlight,
    });

    if (flowChanged) {
      const anchorCfi =
        this.resolveCurrentLocation()?.start.cfi ??
        this.current?.start.cfi ??
        this.rendition?.location?.start.cfi ??
        this.pendingFlowSwapCfi ??
        this.initialDisplayTarget ??
        null;
      const fallbackHref =
        this.resolveCurrentLocation()?.start.href ??
        this.current?.start.href ??
        this.rendition?.location?.start.href ??
        null;
      this.pendingFlowSwapCfi = anchorCfi;
      this.appliedThemeKey = nextThemeKey;
      if (this.viewportTarget) {
        this.viewportTarget.style.background = palette.background;
        this.viewportTarget.style.colorScheme = this.colorSchemeFor(value.mode);
      }
      this.themeCss = this.buildThemeCss(value, palette, this.appliedStageAxis);
      this.flowSwapGeneration += 1;
      void this.swapRenditionForFlow(value, anchorCfi, fallbackHref, this.flowSwapGeneration);
      return;
    }

    const layoutChanged =
      previous !== null &&
      (previous.columns !== value.columns ||
        previous.fontFamily !== value.fontFamily ||
        previous.fontSize !== value.fontSize ||
        previous.lineHeight !== value.lineHeight ||
        previous.margin !== value.margin ||
        previous.bottomMargin !== value.bottomMargin ||
        previous.paragraphSpacing !== value.paragraphSpacing ||
        previous.letterSpacing !== value.letterSpacing ||
        previous.wordSpacing !== value.wordSpacing ||
        previous.alignment !== value.alignment ||
        previous.publisherStyles !== value.publisherStyles ||
        previous.hyphenation !== value.hyphenation);
    const tokensChanged = this.appliedThemeKey !== null && this.appliedThemeKey !== nextThemeKey;
    const needsAxisCheck =
      !previous || previous.mode !== value.mode || tokensChanged || layoutChanged;
    const currentAxis = needsAxisCheck ? this.getAxis() : this.appliedStageAxis;
    const nextCss = this.buildThemeCss(value, palette, currentAxis);
    const nextHighlightStyleKey = JSON.stringify({
      highlight: palette.highlight,
      searchHighlight: palette.searchHighlight,
    });
    const highlightsNeedUpdate =
      previous !== null &&
      (this.highlightsBySection.size > 0 ||
        this.unscopedHighlightCfis.length > 0 ||
        this.searchHighlight !== null) &&
      (previous.mode !== value.mode ||
        tokensChanged ||
        this.highlightStyleKey !== nextHighlightStyleKey);
    const themeChanged =
      !previous ||
      previous.mode !== value.mode ||
      tokensChanged ||
      layoutChanged ||
      nextCss !== this.themeCss;
    if (!themeChanged && !highlightsNeedUpdate) return;
    const fontChanged = !previous || previous.fontFamily !== value.fontFamily;
    const deferToPendingNavigation = this.hasPendingNavigation();
    const preReflowGeneration = this.locationGeneration;
    let preReflowCfi: string | null = null;
    if (layoutChanged && !deferToPendingNavigation && this.activeTargetOperations === 0) {
      this.reflowAnchorCfi ??= this.resolveCurrentLocation()?.start.cfi ?? null;
      preReflowCfi = this.reflowAnchorCfi;
    }

    this.appliedThemeKey = nextThemeKey;

    if (this.viewportTarget) {
      this.viewportTarget.style.background = palette.background;
      this.viewportTarget.style.colorScheme = this.colorSchemeFor(value.mode);
    }

    this.themeCss = nextCss;
    if (themeChanged) {
      this.syncThemeCss(nextCss, value.publisherStyles, layoutChanged);
    }
    this.syncHighlightUnderlayStacking();

    if (fontChanged) {
      this.fontGeneration += 1;
      const fontGen = this.fontGeneration;
      const activeDocs = this.getLoadedContentDocuments();
      if (value.fontFamily === 'publisher') {
        for (const doc of activeDocs) {
          syncDocumentFontStyles(doc, '');
        }
        this.appliedLayoutState = null;
        this.invalidateVisualIndex();
        if (!layoutChanged) {
          this.expandActiveViews(rendition);
        }
      } else if (activeDocs.length > 0) {
        const hasFontLoadingApi = activeDocs.some((doc) => {
          const fontSet = (doc as Document & { fonts?: { load?: unknown } }).fonts;
          return typeof fontSet?.load === 'function';
        });
        void this.updateActiveDocumentFonts(
          activeDocs,
          value.fontFamily,
          value.fontSize,
          fontGen,
          layoutChanged && hasFontLoadingApi,
          preReflowCfi,
          preReflowGeneration,
          deferToPendingNavigation,
        );
        if (hasFontLoadingApi) {
          if (layoutChanged) {
            this.layoutGeneration += 1;
            this.appliedLayoutState = null;
            this.invalidateTextNodeCache();
            this.syncPaginationLayout(value);
          }
          if (highlightsNeedUpdate) {
            this.syncActiveHighlights(false);
          }
          return;
        }
      }
    }

    if (!layoutChanged) {
      if (highlightsNeedUpdate) {
        this.syncActiveHighlights(false);
      }
      return;
    }
    this.layoutGeneration += 1;
    this.appliedLayoutState = null;
    this.invalidateTextNodeCache();
    this.syncPaginationLayout(value);
    const manager = this.getManager();
    let updatedManagerLayout = manager ? this.isLayoutUpToDate(manager) : false;
    if (!updatedManagerLayout && manager?.stage && typeof manager.updateLayout === 'function') {
      manager.updateLayout();
      updatedManagerLayout = true;
    }
    if (updatedManagerLayout) {
      manager?.views?.forEach?.((view) => {
        view?.pane?.render?.();
      });
    }
    if (deferToPendingNavigation || !preReflowCfi || this.activeTargetOperations > 0) {
      if (!updatedManagerLayout) {
        this.expandActiveViews(rendition);
      } else {
        this.syncActiveHighlights(true);
      }
      this.syncVisibleColumnLinks();
      if (deferToPendingNavigation && this.resolveCurrentLocation()?.start.cfi) {
        this.reflowPending = true;
      }
      return;
    }
    if (updatedManagerLayout) {
      this.syncActiveHighlights(true);
    }
    this.reflowAnchorCfi ??= preReflowCfi;
    this.preserveCfi(this.reflowAnchorCfi, preReflowGeneration);
    this.syncVisibleColumnLinks();
  }

  flushPendingNavigation(allowReflow = true): void {
    const activeOps = this.pendingNavigations.filter((operation) => !operation.aborted);
    const dirtyScrolled =
      activeOps.length === 0 && this.isScrolledFlow() && this.userScrolledSinceRelocation;
    if ((activeOps.length === 0 && !dirtyScrolled) || !this.rendition || !this.applyRelocation) {
      return;
    }
    let located: Location | undefined = this.readCurrentRenditionLocation() ?? undefined;
    if (!located) {
      const renditionWithInternals = this.rendition as Rendition & {
        manager?: EpubManagerLike;
        located?: (raw: unknown) => Location | undefined;
      };
      const manager = renditionWithInternals.manager;
      if (
        typeof manager?.currentLocation === 'function' &&
        typeof renditionWithInternals.located === 'function'
      ) {
        try {
          const raw = manager.currentLocation();
          if (Array.isArray(raw) && raw.length > 0) {
            const candidate = renditionWithInternals.located(raw);
            if (candidate?.start?.cfi && candidate?.end?.cfi) {
              located = candidate;
            }
          }
        } catch {
          // Ignore flush errors when tearing down an incomplete rendition.
        }
      }
    }
    if (!located?.start?.cfi) return;
    if (dirtyScrolled) {
      const prevStart = this.current?.start ?? null;
      const scrolledChanged =
        prevStart !== null &&
        (prevStart.cfi !== located.start.cfi ||
          prevStart.index !== located.start.index ||
          prevStart.displayed.page !== located.start.displayed.page);
      try {
        this.pendingReports.length = 0;
        if (scrolledChanged) {
          this.applyRelocation(located, allowReflow);
        } else {
          this.userScrolledSinceRelocation = false;
          this.current = located;
          this.initialDisplayTarget = null;
          if (this.rendition && 'manager' in this.rendition) {
            (this.rendition as { location?: Location }).location = located;
          }
          this.syncScrollLock();
          this.flushPreReflowCaptures();
          this.syncVisibleColumnLinks();
          this.reportLocation(located, 'page', null);
        }
      } catch {
        // Ignore flush errors when tearing down an incomplete rendition.
      }
      return;
    }
    const firstOp = activeOps[0]!;
    const settledOps = activeOps.filter((operation) => operation.completed || operation.dispatched);
    const effectiveOp = settledOps.at(-1) ?? firstOp;
    const excursionOp = settledOps.find(
      (operation) => operation.origin === 'jump' || operation.origin === 'link',
    );
    const baselineStart =
      (this.current?.start
        ? { cfi: this.current.start.cfi, href: this.current.start.href }
        : null) ?? firstOp.initialStart;
    const compareCfi = baselineStart?.cfi ?? null;
    const moved = compareCfi ? compareCfi !== located.start.cfi : !this.reflowPending;
    const exactReturn =
      effectiveOp.origin === 'return' &&
      effectiveOp.completed &&
      (effectiveOp.targetCfi === null || effectiveOp.targetCfi === located.start.cfi);
    if (!moved && !exactReturn) return;
    try {
      const flushedOp: PendingNavigationOperation = {
        ...effectiveOp,
        origin: excursionOp ? excursionOp.origin : effectiveOp.origin,
        initialStart: baselineStart,
        dispatched: true,
        completed: true,
        completedResizeRevision: this.resizeRevision,
        reportQueued: true,
      };
      const unsettledOps = activeOps.filter(
        (operation) => !operation.completed && !operation.dispatched,
      );
      this.pendingReports.length = 0;
      this.pendingNavigations.length = 0;
      this.pendingNavigations.push(flushedOp, ...unsettledOps);
      this.pendingReports.push({ id: ++this.nextReportId, operation: flushedOp });
      this.applyRelocation(located, allowReflow);
    } catch {
      // Ignore flush errors when tearing down an incomplete rendition.
    }
  }

  private createRendition(target: HTMLElement, appearance: Appearance): void {
    this.assertSpineSanitizerReady();
    const initialRect = target.getBoundingClientRect();
    const rectWidth = initialRect.width > 0 ? initialRect.width : (this.viewportSize?.width ?? 0);
    const rectHeight =
      initialRect.height > 0 ? initialRect.height : (this.viewportSize?.height ?? 0);
    const initialLayout = resolveReaderPaginationLayout(rectWidth, rectHeight, appearance);
    const hasInitialBounds = initialLayout.stageWidth > 0 && initialLayout.stageHeight > 0;
    const isScrolled = appearance.flow === 'scrolled';
    this.appliedStageSize = hasInitialBounds
      ? { width: initialLayout.stageWidth, height: initialLayout.stageHeight }
      : null;
    this.appliedStageAxis = 'horizontal';
    this.appliedStageColumns = isScrolled ? 'single' : appearance.columns;
    type RenditionRenderOptions = NonNullable<Parameters<typeof this.book.renderTo>[1]> & {
      gap?: number;
      offset?: number;
    };
    const renderOptions: RenditionRenderOptions = {
      width: hasInitialBounds ? initialLayout.stageWidth : '100%',
      height: hasInitialBounds ? initialLayout.stageHeight : '100%',
      gap: initialLayout.gap,
      minSpreadWidth: initialLayout.minSpreadWidth,
      manager: isScrolled ? 'continuous' : 'default',
      flow: isScrolled ? 'scrolled' : 'paginated',
      spread: isScrolled ? 'none' : initialLayout.spread,
      ...(isScrolled ? { offset: 0 } : {}),
      resizeOnOrientationChange: typeof ResizeObserver === 'undefined',
      allowScriptedContent: false,
    };
    const spineContentHook = (this.book as unknown as EpubBookLike).spine?.hooks?.content;
    const spineHooksBefore = new Set<unknown>(spineContentHook?.list?.() as unknown[] | undefined);
    this.rendition = this.book.renderTo(target, renderOptions);
    // epub.js registers rendition callbacks (for example injectIdentifier) on the shared
    // book spine and never removes them. Track them so a destroyed rendition cannot throw
    // from a later section load that belongs to its replacement.
    this.renditionSpineHooks = (
      (spineContentHook?.list?.() as AnySpineHookFn[] | undefined) ?? []
    ).filter((hook) => !spineHooksBefore.has(hook));
    this.installViewExpansion(this.rendition);
    this.bindEpubContainer();
    this.installRenditionHooks();
    this.startedListener = () => this.installRenditionHooks();
    this.rendition.on('started', this.startedListener);
  }

  private attachRenditionHooksAndListeners(): void {
    const rendition = this.rendition;
    if (!rendition) return;
    rendition.hooks.content.register((contents: Contents) => this.prepareContents(contents));
    if (!this.unloadedHookRegistered && rendition.hooks.unloaded?.register) {
      this.unloadedHookRegistered = true;
      rendition.hooks.unloaded.register((view: EpubHighlightView | undefined) => {
        this.disposeHighlightView(view);
      });
    }
    if (this.contentSelectionHook) {
      rendition.hooks.content.register(this.contentSelectionHook);
    }
    if (this.relocated) rendition.on('relocated', this.relocated);
    if (this.renderedListener) rendition.on('rendered', this.renderedListener);
    if (this.displayedListener) rendition.on('displayed', this.displayedListener);
    if (this.removedListener) rendition.on('removed', this.removedListener);
    if (this.resizedListener) rendition.on('resized', this.resizedListener);
    if (this.contentTouchStart) rendition.on('touchstart', this.contentTouchStart);
    if (this.contentTouchMove) rendition.on('touchmove', this.contentTouchMove);
    if (this.contentTouchEnd) rendition.on('touchend', this.contentTouchEnd);
    if (this.contentMouseDown) rendition.on('mousedown', this.contentMouseDown);
    if (this.contentMouseMove) rendition.on('mousemove', this.contentMouseMove);
    if (this.contentMouseUp) rendition.on('mouseup', this.contentMouseUp);
    if (this.contentClick) rendition.on('click', this.contentClick);
    if (this.contentKeyboardHook) {
      rendition.hooks.content.register(this.contentKeyboardHook);
    }
  }

  private stopRenditionQueue(rendition: Rendition | null): void {
    if (!rendition) return;
    const internal = rendition as unknown as {
      q?: { stop?: () => void; clear?: () => void; paused?: boolean; running?: unknown };
      starting?: { resolve?: () => void };
    };
    if (typeof internal.q?.stop === 'function') {
      internal.q.stop();
    } else {
      internal.q?.clear?.();
      if (internal.q) {
        internal.q.paused = true;
        internal.q.running = false;
      }
    }
    internal.starting?.resolve?.();
  }

  private deregisterRenditionSpineHooks(): void {
    const contentHook = (this.book as unknown as EpubBookLike | null)?.spine?.hooks?.content;
    for (const hook of this.renditionSpineHooks) {
      contentHook?.deregister?.(hook);
    }
    this.renditionSpineHooks = [];
  }

  private teardownRendition(): void {
    this.clearPendingScrollReport();
    this.stopRenditionQueue(this.rendition);
    this.locationGeneration += 1;
    this.activeNavigationGeneration = null;
    this.synchronousNavigationDepth = 0;
    this.activeReflowTokens.clear();
    this.pendingPreReflowCaptures.clear();
    this.reflowAnchorCfi = null;
    this.reflowPending = false;
    this.renditionStarted = false;
    this.pendingLayoutSync = false;
    this.handlingResizedEvent = false;
    this.pendingStageRecoveryPromise = null;
    this.pendingReports.length = 0;
    this.appliedLayoutState = null;
    this.invalidateTextNodeCache();
    this.pendingPreviousRetry = null;
    this.activeTurn = null;
    this.activeJump = null;
    this.pendingJumpOperation = null;
    this.settledJumpLocation = null;
    this.pendingLinkOperation = null;
    this.clearPendingUserNavigation(true);
    for (const abort of [...this.pendingViewWaits]) {
      abort();
    }
    this.pendingViewWaits.clear();
    for (const contents of [
      ...new Set([...this.trackedContents, ...this.contentLinkStates.keys()]),
    ]) {
      this.cleanupContents(contents);
    }
    this.trackedContents.clear();
    this.hardeningContents.clear();
    this.contentCleanups.clear();
    this.contentLinkStates.clear();
    for (const doc of new Set([
      ...this.savedLightInlineStyles.keys(),
      ...this.lightSurfaceStates.keys(),
    ])) {
      this.restoreLightPublisherSurfaces(doc);
    }
    for (const doc of [...this.excludedPublisherFontDocs]) {
      this.clearExcludedPublisherFontStyles(doc);
    }
    if (this.epubContainer) {
      this.epubContainer.removeEventListener('scroll', this.handleContainerScroll);
      this.epubContainer = null;
    }
    if (this.rendition && this.startedListener) this.rendition.off('started', this.startedListener);
    if (this.rendition && this.relocated) this.rendition.off('relocated', this.relocated);
    if (this.rendition && this.renderedListener) {
      this.rendition.off('rendered', this.renderedListener);
    }
    if (this.rendition && this.displayedListener) {
      this.rendition.off('displayed', this.displayedListener);
    }
    if (this.rendition && this.removedListener) this.rendition.off('removed', this.removedListener);
    if (this.rendition && this.resizedListener) this.rendition.off('resized', this.resizedListener);
    if (this.rendition && this.contentTouchStart) {
      this.rendition.off('touchstart', this.contentTouchStart);
    }
    if (this.rendition && this.contentTouchMove) {
      this.rendition.off('touchmove', this.contentTouchMove);
    }
    if (this.rendition && this.contentTouchEnd) {
      this.rendition.off('touchend', this.contentTouchEnd);
    }
    if (this.rendition && this.contentMouseDown) {
      this.rendition.off('mousedown', this.contentMouseDown);
    }
    if (this.rendition && this.contentMouseMove) {
      this.rendition.off('mousemove', this.contentMouseMove);
    }
    if (this.rendition && this.contentMouseUp) this.rendition.off('mouseup', this.contentMouseUp);
    if (this.rendition && this.contentClick) this.rendition.off('click', this.contentClick);
    if (this.keyboardNavigation || this.contentFocusChange) {
      for (const doc of this.keydownDocuments) {
        if (this.keyboardNavigation) {
          doc.removeEventListener('keydown', this.keyboardNavigation);
        }
        if (this.contentFocusChange) {
          doc.removeEventListener('focusin', this.contentFocusChange);
          doc.removeEventListener('focusout', this.contentFocusChange);
        }
      }
    }
    this.keydownDocuments.clear();
    for (const view of [...this.activeViews.keys()]) {
      this.disposeHighlightView(view);
    }
    this.resizingViews.clear();
    this.cancelPendingSelections();
    this.pendingSelectionCancels.clear();
    this.deregisterRenditionSpineHooks();
    try {
      this.rendition?.destroy();
    } catch {
      // EPUB.js can throw when teardown precedes attachment of its view manager.
    }
    this.appliedStageSize = null;
    this.appliedStageAxis = 'horizontal';
    this.appliedStageColumns = defaultAppearance.columns;
    this.pendingManagerResize = null;
    this.lockedScrollLeft = 0;
    this.lockedScrollTop = 0;
    this.userScrolledSinceRelocation = false;
    this.displayOperationCount = 0;
    this.enqueuingAwaitedDisplay = false;
    this.currentDisplayOwnedBySession = null;
    this.activeTargetOperations = 0;
    this.unloadedHookRegistered = false;
    this.rendition = null;
    this.startedListener = null;
  }

  private async swapRenditionForFlow(
    value: Appearance,
    anchorCfi: string | null,
    fallbackHref: string | null,
    swapGeneration: number,
  ): Promise<void> {
    const target = this.viewportTarget;
    if (!target || this.destroyed) return;
    this.teardownRendition();
    if (this.destroyed || swapGeneration !== this.flowSwapGeneration) return;
    this.initialDisplayTarget = anchorCfi ?? fallbackHref;
    this.createRendition(target, value);
    this.attachRenditionHooksAndListeners();
    const rendition = this.rendition;
    if (!rendition) return;
    const restoreGeneration = this.beginRestoreOperation();
    await rendition.started;
    if (this.spineSanitizerError) throw this.spineSanitizerError;
    if (
      this.destroyed ||
      this.rendition !== rendition ||
      swapGeneration !== this.flowSwapGeneration
    ) {
      return;
    }
    this.renditionStarted = true;
    this.assertSpineSanitizerReady();
    this.instrumentRenditionManager();
    this.installViewExpansion(rendition);
    this.installRenditionHooks();
    this.bindEpubContainer();
    if (!this.isCurrentLocationOperation(restoreGeneration)) return;
    const latestAppearance = this.appearance ?? value;
    this.applyPreDisplayStageSettings(latestAppearance);
    this.activeTargetOperations += 1;
    try {
      await this.runDisplayOperation(async () => {
        if (anchorCfi) {
          try {
            await rendition.display(anchorCfi);
            return;
          } catch {
            // Fall back to section href or start of book if CFI display fails.
          }
        }
        if (fallbackHref) {
          try {
            await rendition.display(fallbackHref);
            return;
          } catch {
            // Fall back to opening the start of the book.
          }
        }
        await rendition.display();
      });
    } catch {
      return;
    } finally {
      this.activeTargetOperations = Math.max(0, this.activeTargetOperations - 1);
      if (this.activeTargetOperations === 0) this.flushPreReflowCaptures();
    }
    if (
      this.destroyed ||
      this.rendition !== rendition ||
      swapGeneration !== this.flowSwapGeneration
    ) {
      return;
    }
    this.pendingFlowSwapCfi = null;
    this.bindEpubContainer();
    this.syncScrollLock();
    const activeAppearance = this.appearance ?? value;
    const palette = this.resolvePalette(activeAppearance.mode);
    const nextCss = this.buildThemeCss(activeAppearance, palette, this.getAxis());
    this.themeCss = nextCss;
    this.syncThemeCss(nextCss, activeAppearance.publisherStyles, false);
    this.syncPaginationLayout(activeAppearance, true);
    this.syncActiveHighlights(true);
    this.syncHighlightUnderlayStacking();
    this.restoreScrolledLookaheadOffset();
    await rendition.reportLocation?.();
  }

  destroy(): void {
    this.clearPendingScrollReport();
    this.flowSwapGeneration += 1;
    this.pendingFlowSwapCfi = null;
    this.contentSelectionHook = null;
    this.contentKeyboardHook = null;
    if (!this.destroyed) {
      this.flushPendingNavigation(false);
    }
    this.destroyed = true;
    this.detachBookOpenError();
    this.activeSearchAbort?.abort();
    this.activeSearchAbort = null;
    this.clearActiveChapterSearch();
    this.resolveDestroyed?.();
    this.fontGeneration += 1;
    this.illustrationGeneration += 1;
    this.footnoteGeneration += 1;
    this.pointerGesture = null;
    this.lastContentScrollAt = 0;
    this.onIllustration = null;
    this.onFootnotePopover = null;
    this.onExternalLink = null;
    this.onSwipeDrag = null;
    this.layoutGeneration = 0;
    if (this.tapBoundsTarget && this.viewportClick) {
      this.tapBoundsTarget.removeEventListener('click', this.viewportClick);
    }
    this.tapBoundsTarget = null;
    this.viewportClick = null;
    this.teardownRendition();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.viewportSize = null;
    this.viewportTarget = null;
    this.resizeRevision = 0;
    this.initialDisplayTarget = null;
    this.aligningFocusTarget = null;
    this.relocated = null;
    this.applyRelocation = null;
    this.renderedListener = null;
    this.displayedListener = null;
    this.removedListener = null;
    this.resizedListener = null;
    this.contentTouchStart = null;
    this.contentTouchMove = null;
    this.contentTouchEnd = null;
    this.contentMouseDown = null;
    this.contentMouseMove = null;
    this.contentMouseUp = null;
    this.contentClick = null;
    this.keyboardNavigation = null;
    this.contentFocusChange = null;
    this.touchGesture = null;
    this.mouseGesture = null;
    this.selectionActive = false;
    this.suppressClickUntil = 0;
    this.cancelMouseClickUntil = 0;
    this.onLocation = null;
    this.onSelection = undefined;
    this.current = null;
    this.lastDisplayRequestId = 0;
    this.lastDisplayAborted = false;
    this.initialRestoreReportedCfi = null;
    this.suppressUserReportBindingCount = 0;
    this.inResizeExecution = false;
    this.appearance = null;
    this.themeCss = '';
    this.appliedThemeKey = null;
    this.paletteCache.clear();
    this.highlightStyleKey = null;
    this.highlightsBySection.clear();
    this.unscopedHighlightCfis = [];
    this.searchHighlight = null;
    this.searchAnchorCfi = null;
    const book = this.book as unknown as EpubBookLike;
    for (const section of [
      ...(this.spine?.sections ?? []),
      ...(Array.isArray(book.spine?.spineItems) ? book.spine.spineItems : []),
    ]) {
      clearSpineSectionState(section);
    }
    this.spine = null;
    this.tocAnchorsCache = null;
    this.stylesheetCache.clear();
    // EPUB.js 0.3 revokes its archive cache's keys, which are file paths.
    const replacementList = Array.isArray(book.resources?.replacementUrls)
      ? (book.resources.replacementUrls as Array<string | undefined>)
      : [];
    const urls = new Set([
      ...Object.values(book.archive?.urlCache ?? {}),
      ...replacementList,
      ...this.createdBlobUrls,
    ]);
    this.createdBlobUrls.clear();
    for (const url of urls) {
      if (typeof url === 'string' && url.startsWith('blob:')) URL.revokeObjectURL(url);
    }
    if (!this.bookDestroyed) {
      this.bookDestroyed = true;
      const destroyedBook = this.book as unknown as {
        loaded?: unknown;
        loading?: unknown;
        opening?: unknown;
        openContainer?: () => Promise<string>;
        openPackaging?: () => Promise<void>;
        unpack?: () => void;
        replacements?: () => Promise<unknown[]>;
      };
      destroyedBook.openContainer = async () => '';
      destroyedBook.openPackaging = async () => {};
      destroyedBook.unpack = () => {};
      destroyedBook.replacements = async () => [];
      try {
        this.book.destroy();
      } catch {
        // Malformed epub.js books with missing spine hooks can throw inside Spine.destroy().
      }
      const noopDeferred = {
        resolve: () => {},
        reject: () => {},
        promise: Promise.resolve(),
      };
      const bookStageKeys = [
        'manifest',
        'spine',
        'metadata',
        'cover',
        'navigation',
        'pageList',
        'resources',
        'displayOptions',
      ] as const;
      destroyedBook.loaded ??= Object.fromEntries(
        bookStageKeys.map((stage) => [stage, Promise.resolve()]),
      );
      destroyedBook.loading ??= Object.fromEntries(
        bookStageKeys.map((stage) => [stage, noopDeferred]),
      );
      destroyedBook.opening = noopDeferred;
    }
  }

  private cancelPendingSelections(): void {
    for (const cancel of [...this.pendingSelectionCancels]) {
      cancel();
    }
  }

  private isContentsAlive(contents: Contents): boolean {
    if (!this.rendition || this.unloadedContents.has(contents)) return false;
    const frame =
      (contents.window?.frameElement as Node | null | undefined) ??
      this.contentsFrames.get(contents);
    const container = this.bindEpubContainer(contents);
    return !container || !frame || container.contains(frame);
  }

  private cleanupDetachedContents(): void {
    for (const contents of [...this.trackedContents]) {
      if (!this.isContentsAlive(contents)) {
        this.cleanupContents(contents);
      }
    }
  }

  private isViewAlive(view: EpubHighlightView): boolean {
    if (!this.rendition || !view.element || !view.contents || view.displayed === false) {
      return false;
    }
    const container = this.bindEpubContainer(view.contents as unknown as Contents);
    if (container && !container.contains(view.element)) return false;
    const rendition = this.rendition as unknown as {
      views?: () =>
        | EpubHighlightView[]
        | {
            indexOf?: (item: EpubHighlightView) => number;
            forEach?: (callback: (item: EpubHighlightView) => void) => void;
          };
    };
    if (typeof rendition.views === 'function') {
      const views = rendition.views();
      if (Array.isArray(views)) return views.includes(view);
      if (typeof views?.indexOf === 'function') return views.indexOf(view) !== -1;
      if (typeof views?.forEach === 'function') {
        let found = false;
        views.forEach((item) => {
          if (item === view) found = true;
        });
        return found;
      }
    }
    return true;
  }

  private resolveViewSectionIndex(
    view: EpubHighlightView,
    section?: { index?: number },
  ): number | null {
    const index =
      view.index ?? section?.index ?? view.section?.index ?? view.contents?.sectionIndex;
    return typeof index === 'number' && Number.isFinite(index) ? index : null;
  }

  private registerHighlightView(
    view: EpubHighlightView,
    section?: { index?: number },
  ): ActiveHighlightViewState {
    const sectionIndex = this.resolveViewSectionIndex(view, section);
    const contents = (view.contents as unknown as Contents | undefined) ?? null;
    if (contents) {
      this.unloadedContents.delete(contents);
      const frame = contents.window?.frameElement as Node | null | undefined;
      if (frame) this.contentsFrames.set(contents, frame);
    }
    const existing = this.activeViews.get(view);
    if (existing) {
      if (sectionIndex !== null) existing.sectionIndex = sectionIndex;
      if (contents) existing.contents = contents;
      return existing;
    }
    const onResize =
      typeof view.on === 'function'
        ? () => {
            if (this.resizingViews.has(view) || !this.isViewAlive(view)) return;
            const currentState = this.activeViews.get(view);
            if (currentState) this.syncViewHighlights(view, currentState, false);
          }
        : null;
    const state: ActiveHighlightViewState = {
      sectionIndex,
      overlay: null,
      contents,
      onResize,
    };
    this.activeViews.set(view, state);
    if (onResize) view.on?.('resized', onResize);
    return state;
  }

  private collectActiveViews(): void {
    const rendition = this.rendition as unknown as {
      views?: () =>
        EpubHighlightView[] | { forEach?: (callback: (view: EpubHighlightView) => void) => void };
    } | null;
    const views = rendition?.views?.();
    if (!views) return;
    if (Array.isArray(views)) {
      for (const view of views) {
        if (view && this.isViewAlive(view)) this.registerHighlightView(view);
      }
      return;
    }
    views.forEach?.((view: EpubHighlightView) => {
      if (view && this.isViewAlive(view)) this.registerHighlightView(view);
    });
  }

  private handleViewRendered(
    section: { index?: number } | undefined,
    view: EpubHighlightView | undefined,
  ): void {
    this.cleanupDetachedContents();
    for (const existingView of [...this.activeViews.keys()]) {
      if (existingView !== view && !this.isViewAlive(existingView)) {
        this.disposeHighlightView(existingView);
      }
    }
    if (!view || !this.isViewAlive(view)) return;
    const doc = view.contents?.document;
    if (doc) {
      const mode = this.appearance?.mode ?? 'light';
      const publisherStyles = this.appearance?.publisherStyles !== false;
      if (this.colorSchemeFor(mode) === 'light' && publisherStyles) {
        const lightPalette = this.resolvePalette(mode);
        if (!this.isLightPublisherSurfaceStateFresh(doc, lightPalette)) {
          this.restoreLightPublisherSurfaces(doc);
          this.syncLightPublisherSurfaces(doc, lightPalette);
        }
      } else if (mode === 'dark' && !this.savedLightInlineStyles.has(doc)) {
        this.syncDarkDiagramSurfaces(
          doc,
          this.resolvePalette('dark'),
          this.resolvePalette('light'),
          publisherStyles,
        );
      }
    }
    const state = this.registerHighlightView(view, section);
    this.syncViewHighlights(view, state, true);
  }

  private syncActiveHighlights(checkResize: boolean): void {
    this.collectActiveViews();
    for (const [view, state] of [...this.activeViews.entries()]) {
      if (!this.isViewAlive(view)) {
        this.disposeHighlightView(view);
        continue;
      }
      this.syncViewHighlights(view, state, checkResize);
    }
  }

  private getHighlightCfisForSection(sectionIndex: number | null): readonly string[] {
    const scoped = sectionIndex !== null ? this.highlightsBySection.get(sectionIndex) : undefined;
    if (!scoped || scoped.length === 0) return this.unscopedHighlightCfis;
    if (this.unscopedHighlightCfis.length === 0) return scoped;
    return [...scoped, ...this.unscopedHighlightCfis];
  }

  private syncViewHighlights(
    view: EpubHighlightView,
    state: ActiveHighlightViewState,
    checkResize: boolean,
  ): void {
    const cfis = this.getHighlightCfisForSection(state.sectionIndex);
    const activeSearchCfi =
      state.sectionIndex !== null && this.searchHighlight?.sectionIndex === state.sectionIndex
        ? this.searchHighlight.cfi
        : null;
    if (!view.element || !view.contents || (cfis.length === 0 && activeSearchCfi === null)) {
      state.overlay?.remove();
      state.overlay = null;
      return;
    }
    if (checkResize && view.contents.resizeCheck) {
      this.resizingViews.add(view);
      try {
        view.contents.resizeCheck();
      } catch {
        // Contents.resizeCheck can throw when a document is unloading or lacks Range layout metrics.
      } finally {
        this.resizingViews.delete(view);
      }
      if (!this.isViewAlive(view)) {
        this.disposeHighlightView(view);
        return;
      }
    }
    this.renderViewHighlights(view, state, cfis, activeSearchCfi);
  }

  private renderViewHighlights(
    view: EpubHighlightView,
    state: ActiveHighlightViewState,
    cfis: readonly string[],
    activeSearchCfi: string | null = null,
  ): void {
    const container = view.element;
    const contents = view.contents;
    if (!container || !contents) return;

    const containerRect = container.getBoundingClientRect?.();
    const iframeRect = view.iframe?.getBoundingClientRect?.();
    const offsetLeft = iframeRect && containerRect ? iframeRect.left - containerRect.left : 0;
    const offsetTop = iframeRect && containerRect ? iframeRect.top - containerRect.top : 0;
    const overlayWidth = Math.max(
      iframeRect?.width ?? 0,
      view.iframe?.scrollWidth ?? 0,
      container.scrollWidth ?? 0,
      Number.parseFloat(view.iframe?.style.width ?? '') || 0,
      Number.parseFloat(container.style.width ?? '') || 0,
    );
    const overlayHeight = Math.max(
      iframeRect?.height ?? 0,
      view.iframe?.scrollHeight ?? 0,
      container.scrollHeight ?? 0,
      Number.parseFloat(view.iframe?.style.height ?? '') || 0,
      Number.parseFloat(container.style.height ?? '') || 0,
    );
    const scrollX = contents.window?.scrollX ?? 0;
    const scrollY = contents.window?.scrollY ?? 0;

    const resolveMarkRects = (cfi: string): DOMRect[] | null => {
      let range: Range | null | undefined;
      try {
        range = contents.range(cfi);
      } catch {
        return null;
      }
      if (!range) return null;
      let rects: DOMRect[];
      try {
        rects = filterClientRects(Array.from(range.getClientRects()));
      } catch {
        return null;
      }
      return rects.length > 0 ? rects : null;
    };

    const marks: Array<{ cfi: string; rects: DOMRect[]; searchMatch: boolean }> = [];
    for (const cfi of cfis) {
      const rects = resolveMarkRects(cfi);
      if (rects) {
        marks.push({ cfi, rects, searchMatch: false });
      }
    }
    if (activeSearchCfi) {
      const searchRects = resolveMarkRects(activeSearchCfi);
      if (searchRects) {
        marks.push({ cfi: activeSearchCfi, rects: searchRects, searchMatch: true });
      }
    }

    if (marks.length === 0) {
      state.overlay?.remove();
      state.overlay = null;
      return;
    }

    const doc = container.ownerDocument;
    const overlay = state.overlay ?? doc.createElementNS(SVG_NS, 'svg');
    overlay.classList.add('turnleaf-highlight-layer');
    overlay.setAttribute('aria-hidden', 'true');
    overlay.setAttribute('focusable', 'false');
    overlay.setAttribute('pointer-events', 'none');
    overlay.style.position = 'absolute';
    overlay.style.top = `${offsetTop}px`;
    overlay.style.left = `${offsetLeft}px`;
    overlay.style.width = overlayWidth > 0 ? `${overlayWidth}px` : '100%';
    overlay.style.height = overlayHeight > 0 ? `${overlayHeight}px` : '100%';
    overlay.style.pointerEvents = 'none';
    overlay.style.zIndex = '0';
    if (view.iframe) {
      view.iframe.style.position = 'relative';
      view.iframe.style.zIndex = '1';
      view.iframe.style.backgroundColor = 'transparent';
    }

    const palette = this.resolvePalette(this.appearance?.mode ?? 'light');
    const highlightStyles = palette.highlight;
    const searchHighlightStyles = palette.searchHighlight;
    this.highlightStyleKey = JSON.stringify({
      highlight: highlightStyles,
      searchHighlight: searchHighlightStyles,
    });

    const fragment = doc.createDocumentFragment();
    for (const mark of marks) {
      const group = doc.createElementNS(SVG_NS, 'g');
      group.classList.add('turnleaf-highlight');
      if (mark.searchMatch) {
        group.classList.add('turnleaf-search-highlight');
        group.dataset.searchMatch = 'true';
      }
      group.dataset.epubcfi = mark.cfi;
      const styles = mark.searchMatch ? searchHighlightStyles : highlightStyles;
      for (const [attr, attrValue] of Object.entries(styles)) {
        group.setAttribute(attr, attrValue);
      }
      group.style.mixBlendMode = styles['mix-blend-mode'];
      for (const rect of mark.rects) {
        const node = doc.createElementNS(SVG_NS, 'rect');
        node.setAttribute('x', String(rect.left + scrollX));
        node.setAttribute('y', String(rect.top + scrollY));
        node.setAttribute('width', String(rect.width));
        node.setAttribute('height', String(rect.height));
        group.appendChild(node);
      }
      fragment.appendChild(group);
    }

    overlay.replaceChildren(fragment);
    if (overlay.parentNode !== container) {
      container.appendChild(overlay);
    }
    state.overlay = overlay;
  }

  private disposeHighlightView(view: EpubHighlightView | undefined): void {
    if (!view) return;
    this.resizingViews.delete(view);
    const state = this.activeViews.get(view);
    if (state) {
      if (state.onResize) view.off?.('resized', state.onResize);
      state.overlay?.remove();
      state.overlay = null;
      this.activeViews.delete(view);
      if (state.contents) this.cleanupContents(state.contents);
    }
    if (view.contents) this.cleanupContents(view.contents as unknown as Contents);
    if (
      state?.sectionIndex !== null &&
      state?.sectionIndex !== undefined &&
      this.activeChapterSearch?.sectionIndex === state.sectionIndex &&
      !this.canCacheChapterSearchSection(
        this.activeChapterSearch.section,
        Boolean(this.activeChapterSearch.section.contents),
      )
    ) {
      this.clearActiveChapterSearch();
    }
  }

  private frameTitle(): string {
    return this.title.trim() || 'Book content';
  }

  private async prepareContents(contents: Contents): Promise<void> {
    const readiness = this.getContentReadiness(contents);
    const frame = contents.window?.frameElement;
    if (frame) this.contentsFrames.set(contents, frame);
    disableEpubSelectionListeners(contents as unknown as EpubRuntimeContents);
    const preHardeningLinks = this.contentLinkStates.get(contents);
    if (preHardeningLinks) {
      for (const link of preHardeningLinks.links) {
        this.restoreSavedTabIndex(link);
      }
      this.contentLinkStates.delete(contents);
    }
    this.wrapContentsDestroy(contents);
    this.hardeningContents.add(contents);
    try {
      if (frame) frame.setAttribute('title', this.frameTitle());
      this.instrumentContentsWritingMode(contents as EpubContentsInternal);
      const mutableContents = contents as Contents & {
        textWidth?: (() => number) & { _isMockFunction?: boolean };
      };
      if (
        typeof mutableContents.textWidth === 'function' &&
        mutableContents.textWidth !== clampedContentsTextWidth &&
        !mutableContents.textWidth._isMockFunction
      ) {
        mutableContents.textWidth = () =>
          measureClampedContentsTextWidth(
            contents as unknown as {
              document?: Document | null;
              content?: HTMLElement | null;
              window?: Window | null;
            },
          );
      }
      try {
        await this.harden(contents);
      } finally {
        this.hardeningContents.delete(contents);
      }
      this.invalidateTextNodeCache(contents.document);
      if (!this.isContentsAlive(contents)) return;
      this.wrapContentsColumns(contents);
      this.syncRenderedViewWritingMode(contents);
      if (!this.isContentsAlive(contents)) return;
      this.refreshViewForContents(contents);
      this.prepareContentIllustrations(contents);
      this.registerContentFocusAndLinks(contents);
      this.clearDefaultLinkHandlers(contents);
      await this.applyFontsToDocumentBeforeDisplay(contents);
      if (!this.isContentsAlive(contents)) return;
      if (!readiness.awaitingExpansion) {
        this.syncContentsVisibleColumnLinks(contents);
        this.syncVisibleColumnLinks();
      }
    } finally {
      readiness.resolve();
    }
  }

  private prepareContentIllustrations(contents: Contents): void {
    const doc = contents.document;
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    const win = contents.window ?? doc.defaultView ?? null;
    const candidates = doc.querySelectorAll('img, svg');
    this.runInternalLightSurfaceWrite(doc, () => {
      for (let i = 0; i < candidates.length; i += 1) {
        const candidate = candidates[i]!;
        if (!isStandaloneIllustrationElement(candidate, doc, win)) continue;
        candidate.setAttribute(ILLUSTRATION_CONTROL_ATTR, '');
        candidate.setAttribute('role', 'button');
        candidate.setAttribute('aria-haspopup', 'dialog');
        if (candidate.localName === 'svg' && candidate.getAttribute('focusable') === 'false') {
          if (!candidate.hasAttribute(SAVED_FOCUSABLE_ATTR)) {
            candidate.setAttribute(SAVED_FOCUSABLE_ATTR, 'false');
          }
          candidate.setAttribute('focusable', 'true');
        }
        const existingTabIndex = Number.parseInt(candidate.getAttribute('tabindex') ?? '', 10);
        if (!Number.isFinite(existingTabIndex) || existingTabIndex < 0) {
          candidate.setAttribute('tabindex', '0');
        }
        const authoredAriaLabel = candidate.hasAttribute(ILLUSTRATION_FALLBACK_LABEL_ATTR)
          ? ''
          : (candidate.getAttribute('aria-label') ?? '').trim();
        const labelledBy = resolveElementAriaLabelledBy(candidate).trim();
        const explicitImgAlt =
          candidate.localName === 'img' ? (candidate.getAttribute('alt') ?? '').trim() : '';
        if (!authoredAriaLabel && !labelledBy && !explicitImgAlt) {
          const { alt, caption } = extractIllustrationText(candidate);
          candidate.setAttribute(
            'aria-label',
            alt || caption || t('reader.imageViewer.illustrationAlt'),
          );
          candidate.setAttribute(ILLUSTRATION_FALLBACK_LABEL_ATTR, 'fallback');
        }
      }
    });
  }

  private clearDefaultLinkHandlers(contents: Contents): void {
    const state = this.getOrCreateContentLinkState(contents);
    if (!state) return;
    for (let i = 0; i < state.links.length; i += 1) {
      const link = state.links[i]!;
      if (link.matches?.(FOCUSABLE_LINK_SELECTOR) && 'onclick' in link) {
        link.onclick = null;
      }
    }
  }

  private async harden(contents: Contents): Promise<void> {
    if (this.destroyed) return;
    const doc = contents.document;
    if (!doc) return;
    const fallbackLanguage = resolveBookPrimaryLanguage(this.book as unknown as EpubBookLike);
    if (!this.sanitizedDocuments.has(doc)) {
      await sanitizeEpubDocument(
        doc,
        this.stylesheetCache,
        async (href, currentDocument, context) => {
          if (!isLocalContentUrl(href, currentDocument)) {
            return null;
          }
          const targetUrl = new URL(href, currentDocument.baseURI);
          const loaded =
            context?.depth !== undefined || context?.budget !== undefined
              ? await resolveLocalStylesheet(
                  targetUrl,
                  new Set([targetUrl.href]),
                  context.depth ?? 0,
                  context.budget,
                )
              : await loadLocalStylesheet(targetUrl, this.stylesheetCache);
          if (loaded !== null) return loaded;
          return this.loadArchiveStylesheet(targetUrl);
        },
        { fallbackLanguage },
      );
      if (this.destroyed || !this.isContentsAlive(contents)) return;
      this.sanitizedDocuments.add(doc);
    } else {
      applyFallbackDocumentLanguage(doc, fallbackLanguage);
    }
    const publisherStyles = this.appearance?.publisherStyles !== false;
    const activeMode = this.appearance?.mode ?? 'light';
    const lightPalette =
      this.colorSchemeFor(activeMode) === 'light' && publisherStyles
        ? this.resolvePalette(activeMode)
        : null;
    const needsSurfaceSync =
      !lightPalette || !this.isLightPublisherSurfaceStateFresh(doc, lightPalette);
    if (needsSurfaceSync) {
      this.restoreLightPublisherSurfaces(doc);
      this.syncPublisherStyles(doc, publisherStyles);
    }
    syncDocumentWritingMode(doc);
    if (this.themeCss) {
      this.applyThemeCssToDocument(doc, this.themeCssForDocument(doc));
    }
    if (needsSurfaceSync) {
      if (lightPalette) {
        this.syncLightPublisherSurfaces(doc, lightPalette);
      } else if (activeMode === 'dark') {
        this.syncDarkDiagramSurfaces(
          doc,
          this.resolvePalette('dark'),
          this.resolvePalette('light'),
          publisherStyles,
        );
      }
    }
    if (!publisherStyles) {
      (contents as unknown as { expand?: () => void }).expand?.();
    }
  }

  private async loadArchiveStylesheet(url: URL): Promise<string | null> {
    if (url.protocol !== 'blob:') return null;
    const book = this.book as unknown as EpubBookLike & {
      resolve?: (path: string, absolute?: boolean) => string;
    };
    const resources = book.resources;
    const archive = book.archive;
    if (
      !Array.isArray(resources?.urls) ||
      !Array.isArray(resources.replacementUrls) ||
      typeof archive?.getText !== 'function'
    )
      return null;
    const index = resources.replacementUrls.indexOf(url.href);
    const assetHref = resources.urls[index];
    if (typeof assetHref !== 'string' || !assetHref) return null;
    const archivePath =
      typeof book.resolve === 'function' ? book.resolve(assetHref, false) : assetHref;
    try {
      const raw = await archive.getText(archivePath);
      if (typeof raw !== 'string') return null;
      const manifest = buildManifestAssetLookup(book.resources, (href) =>
        typeof book.resolve === 'function' ? book.resolve(href, false) : href,
      );
      return sanitizeCss(raw, url.href, (reference) =>
        rewriteArchivedCssResource(reference, archive, archivePath, null, {
          baseURI: url.href,
          lookupAssetUrl: manifest?.lookup,
        }),
      );
    } catch {
      return null;
    }
  }

  private instrumentContentsWritingMode(contents: EpubContentsInternal): void {
    if (!contents || typeof contents !== 'object' || this.instrumentedContents.has(contents)) {
      return;
    }
    this.instrumentedContents.add(contents);
    if (typeof contents.writingMode !== 'function') return;
    const originalWritingMode = contents.writingMode.bind(contents);
    contents.writingMode = (mode?: string) => {
      if (!mode && contents.document) {
        const synced = syncDocumentWritingMode(contents.document);
        if (isVerticalWritingMode(synced)) return synced;
      }
      const computed = originalWritingMode(mode);
      if (!mode && !isVerticalWritingMode(computed) && contents.document) {
        const synced = syncDocumentWritingMode(contents.document);
        if (isVerticalWritingMode(synced)) return synced;
      }
      return computed;
    };
  }

  private syncVerticalLayoutMetrics(
    layout: EpubLayoutInternal | undefined,
    manager: EpubManagerInternal,
  ): void {
    if (!layout || !manager.isPaginated || layout.name === 'pre-paginated') return;
    const isVertical = manager.settings?.axis === 'vertical';
    if (isVertical) {
      layout.divisor = 1;
      if (layout.props) layout.props.divisor = 1;
      if (layout.width > 0) {
        const verticalInlineBlockWidth = Math.max(1, layout.width - (layout.gap || 0));
        layout.columnWidth = verticalInlineBlockWidth;
        if (layout.props) layout.props.columnWidth = verticalInlineBlockWidth;
      }
    }
    const targetDelta = isVertical ? layout.height : layout.width;
    if (targetDelta > 0) {
      layout.delta = targetDelta;
      if (layout.props) layout.props.delta = targetDelta;
      if (manager.settings && layout.divisor > 0) {
        manager.settings.offset = targetDelta / layout.divisor;
      }
    }
  }

  private instrumentLayout(layout: EpubLayoutInternal, manager: EpubManagerInternal): void {
    if (this.instrumentedLayouts.has(layout)) return;
    this.instrumentedLayouts.add(layout);
    if (typeof layout.calculate === 'function') {
      const originalCalculate = layout.calculate.bind(layout);
      layout.calculate = (width: number, height: number, gap?: number) => {
        originalCalculate(width, height, gap);
        this.syncVerticalLayoutMetrics(layout, manager);
      };
    }
    if (typeof layout.format === 'function') {
      const originalFormat = layout.format.bind(layout);
      layout.format = (contents: Contents, section?: unknown, axis?: string) => {
        const mode = syncDocumentWritingMode(contents?.document);
        if (
          this.themeCss &&
          contents?.document &&
          !contents.document.getElementById(TURNLEAF_STYLE_ID)
        ) {
          this.applyThemeCssToDocument(
            contents.document,
            this.themeCssForDocument(contents.document),
          );
        }
        this.wrapContentsColumns(contents);
        const isVertical =
          isVerticalWritingMode(mode) ||
          axis === 'vertical' ||
          manager.settings?.axis === 'vertical';
        const internalContents = contents as EpubContentsInternal;
        if (
          isVertical &&
          layout.name !== 'pre-paginated' &&
          layout._flow === 'paginated' &&
          typeof internalContents?.columns === 'function'
        ) {
          layout.delta = layout.height;
          if (layout.props) layout.props.delta = layout.height;
          const verticalColumnSize = Math.max(1, layout.height - layout.gap);
          const result = internalContents.columns(
            layout.width,
            layout.height,
            verticalColumnSize,
            layout.gap,
            this.getDirection(),
          );
          this.invalidateVisualIndex(contents?.document);
          return result;
        }
        return originalFormat(contents, section, axis);
      };
    }
  }

  private instrumentView(
    view: EpubViewInternal,
    manager?: EpubManagerInternal,
    getClearEpoch?: () => number,
  ): EpubViewInternal {
    if (!view || typeof view !== 'object' || this.instrumentedViews.has(view)) return view;
    this.instrumentedViews.add(view);
    const createdClearEpoch = getClearEpoch?.() ?? 0;
    let viewDestroyed = false;
    const isViewAlive = (): boolean =>
      this.rendition !== null &&
      !viewDestroyed &&
      (getClearEpoch ? getClearEpoch() === createdClearEpoch : true) &&
      (!manager?.container || !view.element || manager.container.contains(view.element));
    this.viewLiveness.set(view, isViewAlive);
    if (typeof view.position === 'function') {
      const originalPosition = view.position.bind(view);
      view.position = () => {
        const rect = originalPosition();
        const element = view.element;
        const win = element?.ownerDocument.defaultView;
        if (!element || !win || element.style.willChange !== 'transform') return rect;
        const transform = win.getComputedStyle(element).transform;
        if (!transform || transform === 'none') return rect;
        // epub.js maps the viewport to a CFI using this rectangle. A page slide moves
        // the painted view without moving its columns in the EPUB layout.
        const offset = new DOMMatrixReadOnly(transform).m41;
        return new DOMRect(rect.x - offset, rect.y, rect.width, rect.height);
      };
    }
    if (typeof view.destroy === 'function') {
      const originalDestroy = view.destroy.bind(view);
      view.destroy = (...args: unknown[]) => {
        viewDestroyed = true;
        return originalDestroy(...args);
      };
    }
    if (typeof view.load === 'function') {
      const originalLoad = view.load.bind(view);
      view.load = async (rawContents: string) => {
        const loadedContents = await originalLoad(rawContents);
        if (!isViewAlive()) {
          throw createAbortedViewDisplayError();
        }
        const activeContents = view.contents ?? loadedContents;
        if (activeContents) {
          this.instrumentContentsWritingMode(activeContents);
          this.wrapContentsColumns(activeContents as Contents);
          await this.harden(activeContents as Contents);
          if (!isViewAlive()) {
            throw createAbortedViewDisplayError();
          }
        }
        return loadedContents;
      };
    }
    return view;
  }

  private syncRenderedViewWritingMode(contents: Contents): void {
    const manager = (this.rendition as (Rendition & { manager?: EpubManagerInternal }) | null)
      ?.manager;
    if (!manager?.views?.forEach) return;
    const mode = syncDocumentWritingMode(contents.document);
    const targetAxis: ReaderAxis = isVerticalWritingMode(mode) ? 'vertical' : 'horizontal';
    if (this.themeCss && contents.document) {
      const docCss = this.themeCssForDocument(contents.document);
      if (docCss !== this.themeCss || targetAxis === 'vertical') {
        this.applyThemeCssToDocument(contents.document, docCss);
      }
      if (targetAxis === 'vertical') {
        this.themeCss = docCss;
      }
    }
    let matchedLiveView = false;
    let matchedSection: { href: string; index?: number | undefined } | null = null;
    manager.views.forEach((view) => {
      if (
        view?.contents !== contents ||
        view.displayed === false ||
        this.viewLiveness.get(view)?.() === false
      ) {
        return;
      }
      matchedLiveView = true;
      if (typeof view.section?.href === 'string' && view.section.href) {
        matchedSection = { href: view.section.href, index: view.section.index };
      }
      if (targetAxis === 'vertical' && view.settings?.axis !== 'vertical') {
        view.setAxis?.('vertical');
        manager.updateAxis?.('vertical');
        view.setWritingMode?.(mode);
        manager.writingMode = mode;
        if (manager.layout) {
          this.syncVerticalLayoutMetrics(manager.layout, manager);
          manager.layout.format(contents, view.section, 'vertical');
        }
      }
      if (view.displayed) {
        view.expand?.();
      }
    });
    if (!matchedLiveView) return;
    if (!this.isScrolledFlow() && targetAxis !== this.appliedStageAxis) {
      const appearance = this.appearance ?? defaultAppearance;
      const viewportWidth = this.viewportSize?.width ?? 0;
      const viewportHeight = this.viewportSize?.height ?? 0;
      const nextLayout = resolveReaderPaginationLayout(
        viewportWidth,
        viewportHeight,
        appearance,
        targetAxis,
      );
      const stageSizeMismatch =
        nextLayout.stageWidth > 0 &&
        nextLayout.stageHeight > 0 &&
        (this.appliedStageSize?.width !== nextLayout.stageWidth ||
          this.appliedStageSize.height !== nextLayout.stageHeight);
      if (stageSizeMismatch && this.activeTurn && matchedSection) {
        this.activeTurn.abortedSection = matchedSection;
      }
      this.syncPaginationLayout(appearance, false, targetAxis);
    }
  }

  private instrumentRenditionManager(): void {
    const rendition = this.rendition as
      | (Rendition & {
          settings?: { direction?: string };
          direction?: (dir: string) => void;
          manager?: EpubManagerInternal;
        })
      | null;
    if (!rendition) return;
    const normalizedDirection = this.getDirection();
    if (
      rendition.settings?.direction &&
      rendition.settings.direction !== normalizedDirection &&
      typeof rendition.direction === 'function'
    ) {
      rendition.direction(normalizedDirection);
    }
    const manager = rendition.manager;
    if (!manager || typeof manager !== 'object' || this.instrumentedManagers.has(manager)) return;
    this.instrumentedManagers.add(manager);
    let latestDisplayId = 0;
    let managerClearEpoch = 0;
    let managerResizeEpoch = 0;
    let managerStepEpoch = 0;
    let managerMoveEpoch = 0;
    const getClearEpoch = () => managerClearEpoch;
    if (manager.layout) {
      this.instrumentLayout(manager.layout, manager);
      this.syncVerticalLayoutMetrics(manager.layout, manager);
    }
    manager.views?.forEach?.((view) => {
      this.instrumentView(view, manager, getClearEpoch);
      if (view?.contents) {
        this.instrumentContentsWritingMode(view.contents);
      }
    });
    if (typeof manager.createView === 'function') {
      const originalCreateView = manager.createView.bind(manager);
      manager.createView = (section: unknown, forceRight?: boolean) =>
        this.instrumentView(originalCreateView(section, forceRight), manager, getClearEpoch);
    }
    if (typeof manager.clear === 'function') {
      const originalClear = manager.clear.bind(manager);
      manager.clear = (...args: unknown[]) => {
        managerClearEpoch += 1;
        return originalClear(...args);
      };
    }
    if (typeof manager.resize === 'function') {
      const originalResize = manager.resize.bind(manager);
      manager.resize = (...args: unknown[]) => {
        if (
          !this.inResizeExecution &&
          this.activeTargetOperations === 0 &&
          this.hasPendingPageTurn()
        ) {
          return originalResize(...args);
        }
        managerResizeEpoch += 1;
        return originalResize(...args);
      };
    }
    if (typeof manager.applyLayout === 'function') {
      const originalApplyLayout = manager.applyLayout.bind(manager);
      manager.applyLayout = (nextLayout: EpubLayoutInternal) => {
        this.instrumentLayout(nextLayout, manager);
        originalApplyLayout(nextLayout);
        this.syncVerticalLayoutMetrics(manager.layout, manager);
        this.recordAppliedLayoutState(manager as unknown as EpubManagerLike);
      };
    }
    if (typeof manager.updateLayout === 'function') {
      const originalUpdateLayout = manager.updateLayout.bind(manager);
      manager.updateLayout = () => {
        if (manager.layout) this.instrumentLayout(manager.layout, manager);
        originalUpdateLayout();
        this.syncVerticalLayoutMetrics(manager.layout, manager);
        this.recordAppliedLayoutState(manager as unknown as EpubManagerLike);
      };
    }
    if (typeof manager.updateAxis === 'function') {
      const originalUpdateAxis = manager.updateAxis.bind(manager);
      manager.updateAxis = (axis: string, forceUpdate?: boolean) => {
        originalUpdateAxis(axis, forceUpdate);
        this.syncVerticalLayoutMetrics(manager.layout, manager);
        this.recordAppliedLayoutState(manager as unknown as EpubManagerLike);
      };
    }
    if (typeof manager.moveTo === 'function' && typeof manager.scrollTo === 'function') {
      const originalMoveTo = manager.moveTo.bind(manager);
      manager.moveTo = (offset: { left: number; top: number }, width?: number) => {
        managerMoveEpoch += 1;
        if (
          manager.isPaginated &&
          manager.settings?.axis === 'vertical' &&
          manager.layout &&
          manager.container &&
          typeof manager.scrollTo === 'function'
        ) {
          this.syncVerticalLayoutMetrics(manager.layout, manager);
          const stride = manager.layout.delta || manager.layout.height;
          if (stride > 0) {
            let distY = Math.floor(offset.top / stride) * stride;
            if (distY + stride > manager.container.scrollHeight) {
              distY = Math.max(0, manager.container.scrollHeight - stride);
            }
            manager.scrollTo(0, Math.max(0, distY), true);
            return;
          }
        }
        originalMoveTo(offset, width);
      };
    }
    if (typeof manager.next === 'function') {
      const originalNext = manager.next.bind(manager);
      manager.next = () => {
        managerStepEpoch += 1;
        const dir = manager.settings?.direction;
        const container = manager.container;
        const delta = manager.layout?.delta ?? 0;
        const hasViews = manager.views?.length === undefined || manager.views.length > 0;
        if (
          hasViews &&
          manager.isPaginated &&
          manager.settings?.axis === 'horizontal' &&
          (!dir || dir === 'ltr') &&
          container &&
          delta > 0 &&
          (typeof manager.scrollTo === 'function' || typeof manager.scrollBy === 'function')
        ) {
          const viewportWidth = container.clientWidth || container.offsetWidth || delta;
          const scrollWidth = container.scrollWidth;
          if (viewportWidth > 0 && scrollWidth > 0) {
            const originalLeft = container.scrollLeft + container.offsetWidth + delta;
            const maxScrollLeft = Math.max(0, scrollWidth - viewportWidth);
            const remaining = maxScrollLeft - container.scrollLeft;
            // epub.js advances to the next section whenever
            // `scrollLeft + offsetWidth + delta > scrollWidth`, which skips the
            // final page of a chapter if fractional scrollLeft, DPR rounding,
            // or a 1px viewport/delta mismatch pushes that sum slightly past
            // scrollWidth. If meaningful horizontal content remains, advance to
            // the final page instead of jumping straight to the next chapter.
            if (originalLeft > scrollWidth && remaining > Math.max(2, delta * 0.25)) {
              manager.scrollLeft = container.scrollLeft;
              if (typeof manager.scrollTo === 'function') {
                manager.scrollTo(
                  Math.min(maxScrollLeft, container.scrollLeft + delta),
                  container.scrollTop,
                  true,
                );
              } else {
                manager.scrollBy?.(delta, 0, true);
              }
              return undefined;
            }
          }
        }
        return originalNext();
      };
    }
    const hasNoQueuedRenditionTasks = (): boolean => {
      const queuedCount = (rendition as unknown as { q?: { length?: () => number } }).q?.length?.();
      return queuedCount === undefined || queuedCount === 0;
    };
    const isCurrentManagerView = (
      view: EpubViewInternal | undefined,
      matchCurrent?: () => boolean,
    ): view is EpubViewInternal =>
      Boolean(
        view &&
        view.displayed !== false &&
        (this.viewLiveness.get(view)?.() ?? true) &&
        (!manager.container || !view.element || manager.container.contains(view.element)) &&
        (matchCurrent ? matchCurrent() : true),
      );
    if (typeof manager.display === 'function') {
      const originalDisplay = manager.display.bind(manager);
      manager.display = async (
        section: { href?: string; index?: number },
        target?: string | number,
      ) => {
        const isSectionStart =
          target === undefined || target === section?.href || typeof target === 'number';
        const existingView = manager.views?.find?.(section);
        const displayId = ++latestDisplayId;
        const resizeEpochBefore = managerResizeEpoch;
        const stepEpochBefore = managerStepEpoch;
        const resizeRevisionBefore = this.resizeRevision;
        const locationGenerationBefore = this.locationGeneration;
        const callerAwaitsDisplay =
          this.currentDisplayOwnedBySession ?? this.displayOperationCount > 0;
        const activeDisplaying = (rendition as unknown as ExpandableRendition).displaying;
        const prevOwned = this.currentDisplayOwnedBySession;
        this.currentDisplayOwnedBySession = callerAwaitsDisplay;
        let displayPromise: Promise<unknown>;
        try {
          displayPromise = originalDisplay(section, target);
        } finally {
          this.currentDisplayOwnedBySession = prevOwned;
        }
        const clearEpochAfterStart = managerClearEpoch;
        const moveEpochAfterStart = managerMoveEpoch;
        try {
          await displayPromise;
        } catch (error) {
          if (activeDisplaying && isAbortedViewDisplayError(error)) {
            const expandableRendition = rendition as unknown as ExpandableRendition;
            if (expandableRendition.displaying === activeDisplaying) {
              expandableRendition.displaying = undefined;
            }
            if (callerAwaitsDisplay) {
              activeDisplaying.promise?.catch?.(() => {});
              activeDisplaying.reject?.(error);
            } else {
              activeDisplaying.resolve?.(undefined);
            }
          }
          throw error;
        }
        const isCurrentOperation =
          this.rendition === rendition &&
          displayId === latestDisplayId &&
          clearEpochAfterStart === managerClearEpoch &&
          resizeEpochBefore === managerResizeEpoch &&
          stepEpochBefore === managerStepEpoch &&
          (!isSectionStart || moveEpochAfterStart === managerMoveEpoch) &&
          resizeRevisionBefore === this.resizeRevision &&
          locationGenerationBefore === this.locationGeneration &&
          hasNoQueuedRenditionTasks() &&
          (!activeDisplaying ||
            (rendition as unknown as ExpandableRendition).displaying === activeDisplaying);
        if (!isCurrentOperation) {
          if (activeDisplaying) {
            const error = createAbortedViewDisplayError();
            const expandableRendition = rendition as unknown as ExpandableRendition;
            if (expandableRendition.displaying === activeDisplaying) {
              expandableRendition.displaying = undefined;
            }
            if (callerAwaitsDisplay) {
              activeDisplaying.promise?.catch?.(() => {});
              activeDisplaying.reject?.(error);
            } else {
              activeDisplaying.resolve?.(undefined);
            }
            throw error;
          }
          return;
        }
        if (
          isSectionStart &&
          isCurrentManagerView(
            existingView,
            () => manager.views?.find?.(section) === existingView,
          ) &&
          manager.isPaginated &&
          manager.settings?.axis === 'vertical' &&
          typeof manager.scrollTo === 'function'
        ) {
          const offset = existingView.offset?.() ?? { left: 0, top: 0 };
          manager.scrollTo(offset.left, offset.top, true);
        }
      };
    }
    if (typeof manager.prev === 'function') {
      const originalPrev = manager.prev.bind(manager);
      manager.prev = () => {
        const stepId = ++managerStepEpoch;
        const displayIdBefore = latestDisplayId;
        const resizeEpochBefore = managerResizeEpoch;
        const resizeRevisionBefore = this.resizeRevision;
        const locationGenerationBefore = this.locationGeneration;
        const result = originalPrev();
        const clearEpochAfterStart = managerClearEpoch;
        const moveEpochAfterStart = managerMoveEpoch;
        const prependedView = manager.views?.first?.();
        if (result && typeof result.then === 'function') {
          return result.then((value) => {
            if (
              this.rendition === rendition &&
              stepId === managerStepEpoch &&
              displayIdBefore === latestDisplayId &&
              clearEpochAfterStart === managerClearEpoch &&
              resizeEpochBefore === managerResizeEpoch &&
              moveEpochAfterStart === managerMoveEpoch &&
              resizeRevisionBefore === this.resizeRevision &&
              locationGenerationBefore === this.locationGeneration &&
              hasNoQueuedRenditionTasks() &&
              (!prependedView ||
                isCurrentManagerView(
                  prependedView,
                  () => manager.views?.first?.() === prependedView,
                )) &&
              manager.isPaginated &&
              manager.settings?.axis === 'vertical' &&
              manager.container &&
              manager.layout
            ) {
              this.syncVerticalLayoutMetrics(manager.layout, manager);
              const stride = manager.layout.delta || manager.layout.height;
              manager.scrollTo?.(0, Math.max(0, manager.container.scrollHeight - stride), true);
            }
            return value;
          });
        }
        return result;
      };
    }
  }

  private readonly patchedArchives = new WeakSet<object>();
  private readonly patchedResources = new WeakSet<object>();

  private trackCreatedBlobUrl(url: unknown, onRevoked?: () => void): string | null {
    if (typeof url !== 'string' || !url.startsWith('blob:')) return null;
    if (this.destroyed) {
      URL.revokeObjectURL(url);
      this.createdBlobUrls.delete(url);
      this.stylesheetCache.delete(url);
      onRevoked?.();
      return null;
    }
    this.createdBlobUrls.add(url);
    return url;
  }

  private installArchiveUrlTracker(target: unknown): void {
    const archive = target as EpubArchiveLike | null;
    if (!archive || typeof archive !== 'object' || this.patchedArchives.has(archive)) return;
    this.patchedArchives.add(archive);
    const originalCreateUrl = archive.createUrl;
    if (typeof originalCreateUrl !== 'function') return;
    archive.createUrl = async (url: string, options?: { base64?: boolean | undefined }) => {
      if (this.destroyed) return '';
      const created = await originalCreateUrl.call(archive, url, options);
      if (typeof created === 'string' && created.startsWith('blob:')) {
        const tracked = this.trackCreatedBlobUrl(created, () => {
          if (archive.urlCache && archive.urlCache[url] === created) {
            delete archive.urlCache[url];
          }
        });
        if (!tracked) return '';
      }
      return created;
    };
  }

  private installResourceCssSanitizer(target: unknown): void {
    const resources = target as EpubResourcesLike | null;
    if (!resources || typeof resources !== 'object' || this.patchedResources.has(resources)) return;
    this.patchedResources.add(resources);

    if (resources.settings?.archive) {
      this.installArchiveUrlTracker(resources.settings.archive);
    }

    const baseOrigin = (): string | undefined =>
      typeof window !== 'undefined' && window.location?.href ? window.location.href : undefined;

    const revokeBlobUrl = (url: unknown, archiveCache?: Record<string, string>): void => {
      if (typeof url !== 'string' || !url.startsWith('blob:')) return;
      URL.revokeObjectURL(url);
      this.createdBlobUrls.delete(url);
      this.stylesheetCache.delete(url);
      if (archiveCache) {
        for (const [cacheKey, cachedUrl] of Object.entries(archiveCache)) {
          if (cachedUrl === url) delete archiveCache[cacheKey];
        }
      }
    };

    const purgeRawCssUrls = (archiveOverride?: unknown): void => {
      const archiveCache = (
        (archiveOverride as EpubArchiveLike | undefined) ?? resources.settings?.archive
      )?.urlCache;
      const cssSet = Array.isArray(resources.cssUrls)
        ? new Set(resources.cssUrls.filter((entry): entry is string => typeof entry === 'string'))
        : null;
      if (Array.isArray(resources.urls) && Array.isArray(resources.replacementUrls)) {
        const replacementList = resources.replacementUrls as Array<string | undefined>;
        resources.urls.forEach((href, index) => {
          const isCssEntry =
            typeof href === 'string' && (cssSet ? cssSet.has(href) : /\.css(?:[?#]|$)/i.test(href));
          if (isCssEntry || cssSet === null) {
            revokeBlobUrl(replacementList[index], archiveCache);
            replacementList[index] = '';
          }
        });
      } else if (Array.isArray(resources.replacementUrls)) {
        const replacementList = resources.replacementUrls as Array<string | undefined>;
        for (let i = 0; i < replacementList.length; i += 1) {
          revokeBlobUrl(replacementList[i], archiveCache);
          replacementList[i] = '';
        }
      }
      if (archiveCache) {
        for (const [cacheKey, cachedUrl] of Object.entries(archiveCache)) {
          if (/\.css(?:[?#]|$)/i.test(cacheKey)) {
            revokeBlobUrl(cachedUrl, archiveCache);
          }
        }
      }
    };

    const originalResourceCreateUrl = resources.createUrl;
    if (typeof originalResourceCreateUrl === 'function') {
      resources.createUrl = async (url: string) => {
        if (this.destroyed) return '';
        const isCssResource =
          typeof url === 'string' &&
          (/\.css(?:[?#]|$)/i.test(url) ||
            (Array.isArray(resources.cssUrls) &&
              typeof resources.settings?.resolver === 'function' &&
              resources.cssUrls.some(
                (href) => typeof href === 'string' && resources.settings?.resolver?.(href) === url,
              )));
        if (isCssResource) return '';
        const created = await originalResourceCreateUrl.call(resources, url);
        if (typeof created === 'string' && created.startsWith('blob:')) {
          const tracked = this.trackCreatedBlobUrl(created);
          if (!tracked) return '';
        }
        return created;
      };
    }

    resources.replacements = async () => {
      const urls = Array.isArray(resources.urls) ? resources.urls : [];
      if (this.destroyed) return [];
      if (resources.settings?.replacements === 'none') return urls;
      const cssUrls = new Set(
        Array.isArray(resources.cssUrls)
          ? resources.cssUrls.filter((entry): entry is string => typeof entry === 'string')
          : [],
      );
      const resolveHref = resources.settings?.resolver;
      const replacementUrls = await Promise.all(
        urls.map(async (href) => {
          if (
            this.destroyed ||
            typeof href !== 'string' ||
            !href ||
            cssUrls.has(href) ||
            /\.css(?:[?#]|$)/i.test(href) ||
            typeof resources.createUrl !== 'function'
          ) {
            return '';
          }
          const resolved = resolveResourceManifestHref(href, resolveHref);
          if (!resolved) return '';
          try {
            const replacement = await resources.createUrl(resolved);
            return typeof replacement === 'string' ? replacement : '';
          } catch {
            return '';
          }
        }),
      );
      if (this.destroyed) return [];
      resources.replacementUrls = replacementUrls;
      return replacementUrls;
    };

    const mintCssUrl = (sanitized: string): string | undefined => {
      if (this.destroyed) return undefined;
      if (resources.settings?.replacements === 'base64') {
        return `data:text/css;charset=utf-8,${encodeURIComponent(sanitized)}`;
      }
      const sanitizedUrl = URL.createObjectURL(new Blob([sanitized], { type: 'text/css' }));
      if (!this.trackCreatedBlobUrl(sanitizedUrl)) return undefined;
      void rememberCachedStylesheet(
        sanitizedUrl,
        () => Promise.resolve(sanitized),
        this.stylesheetCache,
      );
      return sanitizedUrl;
    };

    const loadSanitizedResourceCss = async (
      href: string,
      archiveOverride?: unknown,
      resolverOverride?: unknown,
    ): Promise<string | null> => {
      if (
        this.destroyed ||
        typeof href !== 'string' ||
        !href ||
        !isSafeEpubReference(href, 'stylesheet', baseOrigin())
      ) {
        return null;
      }
      const resolveHref =
        (typeof resolverOverride === 'function'
          ? (resolverOverride as (path: string) => string)
          : undefined) ?? resources.settings?.resolver;
      if (typeof resolveHref !== 'function') return null;

      let absolute: string;
      try {
        absolute = resolveHref(href);
      } catch {
        return null;
      }
      if (typeof absolute !== 'string' || !absolute) return null;

      const archiveSource =
        (archiveOverride as EpubArchiveLike | undefined) ?? resources.settings?.archive;
      if (archiveSource && typeof archiveSource.getText === 'function') {
        const archiveUrl = resolveArchiveUrl(absolute, '/');
        if (!archiveUrl) return null;
        try {
          const manifestAssets = buildManifestAssetLookup(resources, resolveHref);
          return await loadArchivedStylesheet(
            archiveSource,
            archiveUrl.pathname,
            null,
            this.stylesheetCache,
            {
              baseURI: baseOrigin(),
              lookupAssetUrl: manifestAssets?.lookup,
              assetUrlCacheKey: manifestAssets?.cacheKey,
              isAborted: () => this.destroyed,
            },
          );
        } catch (error) {
          if (error instanceof CssComplexityLimitError || isAbortedSpineSanitizeError(error)) {
            return null;
          }
          throw error;
        }
      }

      if (typeof resources.settings?.request !== 'function') return null;
      const manifest = buildManifestAssetLookup(resources, resolveHref);
      try {
        return await rememberCachedStylesheet(
          `resource:${absolute}:${manifest?.cacheKey ?? ''}`,
          async () => {
            if (this.destroyed) {
              throw createAbortedSpineSanitizeError();
            }
            const response = resources.settings?.request?.(absolute, 'text');
            if (!response) return null;
            const rawText = await response;
            if (this.destroyed) {
              throw createAbortedSpineSanitizeError();
            }
            if (typeof rawText !== 'string') return null;
            if (rawText.length > MAX_CSS_INPUT_LENGTH) {
              throw new CssComplexityLimitError();
            }
            return sanitizePlainOrTokenizedCss(rawText, baseOrigin(), (reference) =>
              rewriteArchivedCssResource(reference, {}, absolute, null, {
                baseURI: baseOrigin(),
                lookupAssetUrl: manifest?.lookup,
              }),
            );
          },
          this.stylesheetCache,
        );
      } catch (error) {
        if (error instanceof CssComplexityLimitError || isAbortedSpineSanitizeError(error)) {
          return null;
        }
        throw error;
      }
    };

    resources.createCssFile = async (href: string, archive?: unknown, resolver?: unknown) => {
      const sanitized = await loadSanitizedResourceCss(href, archive, resolver);
      if (sanitized === null || this.destroyed) return undefined;
      return mintCssUrl(sanitized);
    };

    resources.replaceCss = async (archive?: unknown, resolver?: unknown) => {
      purgeRawCssUrls(archive);
      if (
        this.destroyed ||
        !Array.isArray(resources.cssUrls) ||
        !Array.isArray(resources.urls) ||
        !Array.isArray(resources.replacementUrls)
      ) {
        return [];
      }
      if (!resources.cssUrls.every((entry) => typeof entry === 'string')) {
        return [];
      }
      const urls = resources.urls;
      const replacementUrls = resources.replacementUrls as Array<string | undefined>;
      const cssUrls = resources.cssUrls as string[];

      const loaded = await Promise.all(
        cssUrls.map(async (href) => ({
          indexInUrls: urls.indexOf(href),
          sanitized: await loadSanitizedResourceCss(href, archive, resolver),
        })),
      );
      if (this.destroyed) return [];

      for (const { indexInUrls, sanitized } of loaded) {
        if (indexInUrls < 0) continue;
        if (sanitized === null) {
          replacementUrls[indexInUrls] = '';
          continue;
        }
        replacementUrls[indexInUrls] = mintCssUrl(sanitized) ?? '';
      }
      return replacementUrls;
    };
  }

  private syncPublisherStyles(document: Document, enabled: boolean): void {
    let authorStylesOrFontInlineChanged = false;
    this.runInternalLightSurfaceWrite(document, () => {
      document.querySelectorAll<HTMLElement>('style, link').forEach((node) => {
        const isAuthorStyle =
          node.localName.toLowerCase() === 'style'
            ? !node.id.startsWith(EPUBJS_THEME_STYLE_PREFIX) && !node.hasAttribute(FONT_STYLE_ATTR)
            : isStylesheetLink(node);
        if (!isAuthorStyle) return;
        const styleNode = node as HTMLStyleElement | HTMLLinkElement;
        const nextDisabled = !enabled;
        if (styleNode.disabled !== nextDisabled) {
          styleNode.disabled = nextDisabled;
          authorStylesOrFontInlineChanged = true;
        }
        if (!enabled) {
          if (!this.authorStyleMedia.has(node)) {
            this.authorStyleMedia.set(node, node.getAttribute('media'));
          }
          if (node.getAttribute('media') !== 'not all') {
            node.setAttribute('media', 'not all');
            authorStylesOrFontInlineChanged = true;
          }
        } else if (this.authorStyleMedia.has(node)) {
          const previousMedia = this.authorStyleMedia.get(node) ?? null;
          if (previousMedia === null) {
            if (node.hasAttribute('media')) {
              node.removeAttribute('media');
              authorStylesOrFontInlineChanged = true;
            }
          } else if (node.getAttribute('media') !== previousMedia) {
            node.setAttribute('media', previousMedia);
            authorStylesOrFontInlineChanged = true;
          }
          this.authorStyleMedia.delete(node);
        }
      });

      document.body?.querySelectorAll<HTMLElement>('*').forEach((element) => {
        if (!enabled) {
          const inlineStyle = element.getAttribute('style');
          if (inlineStyle !== null) {
            const prevFontFamily = element.style?.fontFamily ?? '';
            this.authorInlineStyles.set(element, inlineStyle);
            element.removeAttribute('style');
            if (prevFontFamily !== '') {
              authorStylesOrFontInlineChanged = true;
            }
          }
        } else if (!element.hasAttribute('style')) {
          const savedStyle = this.authorInlineStyles.get(element);
          if (savedStyle !== undefined) {
            element.setAttribute('style', savedStyle);
            this.authorInlineStyles.delete(element);
            if ((element.style?.fontFamily ?? '') !== '') {
              authorStylesOrFontInlineChanged = true;
            }
          }
        }
      });
    });

    if (authorStylesOrFontInlineChanged) {
      this.excludedPublisherFontCssCache.delete(document);
    }
    const cached = this.sectionTextNodeCache.get(document);
    if (cached) {
      cached.styleRevision += 1;
      cached.styleRuleFlags = null;
      cached.visualIndex = null;
    }
  }

  private getLoadedContentDocuments(): Document[] {
    const rendition = this.rendition as
      (Rendition & { getContents?: () => Contents | Contents[] }) | null;
    const fromRendition =
      typeof rendition?.getContents === 'function' ? rendition.getContents() : null;
    const list = Array.isArray(fromRendition)
      ? fromRendition
      : fromRendition
        ? [fromRendition]
        : [];
    const docs = new Set<Document>();
    for (const item of [...list, ...this.trackedContents]) {
      if (item && this.isContentsAlive(item) && item.document) docs.add(item.document);
    }
    (this.rendition as unknown as ExpandableRendition | null)?.views?.()?.forEach?.((view) => {
      if (view && typeof view === 'object' && view.displayed !== false && view.contents?.document) {
        docs.add(view.contents.document);
      }
    });
    return [...docs];
  }

  private async raceViewWait<T>(
    promise: Promise<T>,
    timeoutMs: number,
  ): Promise<{ status: 'resolved'; value: T } | { status: 'timeout' | 'aborted' }> {
    let settle: ((result: { status: 'timeout' | 'aborted' }) => void) | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const abortWait = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      settle?.({ status: 'aborted' });
    };
    this.pendingViewWaits.add(abortWait);
    try {
      return await Promise.race([
        promise.then((value) => ({ status: 'resolved' as const, value })),
        new Promise<{ status: 'timeout' | 'aborted' }>((resolve) => {
          settle = resolve;
          timerId = setTimeout(() => resolve({ status: 'timeout' }), Math.max(0, timeoutMs));
        }),
      ]);
    } finally {
      if (timerId !== null) clearTimeout(timerId);
      this.pendingViewWaits.delete(abortWait);
    }
  }

  private async applyFontsToDocumentBeforeDisplay(contents: Contents): Promise<void> {
    const doc = contents.document;
    if (!doc) return;
    const hasFontLoadingApi =
      typeof (doc as Document & { fonts?: { load?: unknown } }).fonts?.load === 'function';
    if (!hasFontLoadingApi) {
      const appearance = this.appearance;
      if (!appearance || appearance.fontFamily === 'publisher') {
        syncDocumentFontStyles(doc, '');
        return;
      }
      const cachedCss = getCachedReaderFontCss(appearance.fontFamily);
      if (cachedCss !== null) {
        syncDocumentFontStyles(doc, cachedCss);
        return;
      }
      void this.finishDeferredDocumentFontLoad(
        contents,
        loadReaderFontCss(appearance.fontFamily),
        appearance.fontFamily,
        appearance.fontSize,
        this.fontGeneration,
        this.locationGeneration,
      );
      return;
    }
    const deadline = Date.now() + INITIAL_FONT_READY_BUDGET_MS;
    while (this.rendition) {
      const appearance = this.appearance;
      if (!appearance || appearance.fontFamily === 'publisher') {
        syncDocumentFontStyles(doc, '');
        return;
      }
      const { fontFamily, fontSize } = appearance;
      const fontGen = this.fontGeneration;
      const loadGeneration = this.locationGeneration;
      const cachedCss = getCachedReaderFontCss(fontFamily);
      let css: string;
      if (cachedCss === null) {
        const cssPromise = loadReaderFontCss(fontFamily);
        const cssOutcome = await this.raceViewWait(cssPromise, deadline - Date.now());
        if (!this.rendition || cssOutcome.status === 'aborted') return;
        if (fontGen !== this.fontGeneration) continue;
        if (cssOutcome.status !== 'resolved') {
          void this.finishDeferredDocumentFontLoad(
            contents,
            cssPromise,
            fontFamily,
            fontSize,
            fontGen,
            loadGeneration,
          );
          return;
        }
        css = cssOutcome.value;
      } else {
        css = cachedCss;
      }
      syncDocumentFontStyles(doc, css);
      if (!css) return;
      const decodeBudgetMs = Math.max(25, deadline - Date.now());
      const decodePromise = awaitDocumentFonts(
        doc,
        fontFamily,
        this.appearance?.fontSize ?? fontSize,
      );
      const decodeOutcome = await this.raceViewWait(decodePromise, decodeBudgetMs);
      if (!this.rendition || decodeOutcome.status === 'aborted') return;
      if (fontGen !== this.fontGeneration) continue;
      if (decodeOutcome.status === 'timeout') {
        void this.finishDeferredDocumentFontLoad(
          contents,
          Promise.resolve(css),
          fontFamily,
          fontSize,
          fontGen,
          loadGeneration,
          decodePromise,
        );
      }
      return;
    }
  }

  private async finishDeferredDocumentFontLoad(
    contents: Contents,
    cssPromise: Promise<string>,
    fontFamily: Appearance['fontFamily'],
    fontSize: number,
    fontGen: number,
    initialGeneration: number,
    pendingDecode?: Promise<void>,
  ): Promise<void> {
    let reflowGeneration = initialGeneration;
    const captured: { location: Location | null; scrollLeft: number; scrollTop: number } = {
      location: null,
      scrollLeft: 0,
      scrollTop: 0,
    };
    let decodeSettled = false;

    const tryCapturePreReflow = () => {
      if (
        decodeSettled ||
        captured.location !== null ||
        !this.isCurrentLocationOperation(reflowGeneration) ||
        this.activeTargetOperations > 0 ||
        this.hasPendingNavigation() ||
        this.displayOperationCount > 0
      ) {
        return;
      }
      const location = this.resolveCurrentLocation();
      if (location?.start?.cfi) {
        captured.location = location;
        captured.scrollLeft = this.epubContainer?.scrollLeft ?? 0;
        captured.scrollTop = this.epubContainer?.scrollTop ?? 0;
      }
    };

    this.pendingPreReflowCaptures.add(tryCapturePreReflow);
    try {
      const css = await cssPromise;
      if (
        !css ||
        !this.rendition ||
        fontGen !== this.fontGeneration ||
        !this.trackedContents.has(contents) ||
        !this.isContentsAlive(contents) ||
        !contents.document
      ) {
        return;
      }
      if (
        !pendingDecode &&
        !this.isCurrentLocationOperation(reflowGeneration) &&
        this.activeTargetOperations === 0 &&
        !this.hasPendingNavigation() &&
        this.displayOperationCount === 0
      ) {
        reflowGeneration = this.locationGeneration;
        captured.location = null;
      }
      tryCapturePreReflow();
      syncDocumentFontStyles(contents.document, css);
      if (pendingDecode) {
        await Promise.race([
          pendingDecode,
          new Promise<void>((resolve) => setTimeout(resolve, DEFERRED_FONT_DECODE_BUDGET_MS)),
        ]);
      } else {
        await awaitDocumentFonts(
          contents.document,
          fontFamily,
          this.appearance?.fontSize ?? fontSize,
          DEFERRED_FONT_DECODE_BUDGET_MS,
        );
      }
      decodeSettled = true;
    } finally {
      decodeSettled = true;
      this.pendingPreReflowCaptures.delete(tryCapturePreReflow);
    }

    if (
      !this.rendition ||
      fontGen !== this.fontGeneration ||
      !this.trackedContents.has(contents) ||
      !this.isContentsAlive(contents)
    ) {
      return;
    }
    const preReflowLocation = captured.location;
    this.layoutGeneration += 1;
    this.appliedLayoutState = null;
    this.invalidateVisualIndex(contents.document);
    if (
      !preReflowLocation ||
      !this.isCurrentLocationOperation(reflowGeneration) ||
      this.activeTargetOperations > 0 ||
      this.hasPendingNavigation() ||
      (preReflowLocation.start.displayed.page <= 1 &&
        captured.scrollLeft === 0 &&
        captured.scrollTop === 0)
    ) {
      this.expandActiveViews(this.rendition);
      this.syncVisibleColumnLinks();
      return;
    }
    this.reflowAnchorCfi ??= preReflowLocation.start.cfi;
    this.preserveCfi(this.reflowAnchorCfi, reflowGeneration);
    this.syncVisibleColumnLinks();
  }

  private async updateActiveDocumentFonts(
    docs: Document[],
    fontFamily: Appearance['fontFamily'],
    fontSize: number,
    fontGen: number,
    shouldReflow: boolean,
    preReflowCfi: string | null,
    preReflowGeneration: number,
    deferToPendingNavigation: boolean,
  ): Promise<void> {
    const css = await loadReaderFontCss(fontFamily);
    if (!this.rendition || fontGen !== this.fontGeneration) return;
    let anchorCfi = preReflowCfi;
    let waitingForPendingNavigation = deferToPendingNavigation;
    if (
      waitingForPendingNavigation &&
      !anchorCfi &&
      !this.hasPendingNavigation() &&
      this.activeTargetOperations === 0 &&
      this.isCurrentLocationOperation(preReflowGeneration)
    ) {
      this.reflowAnchorCfi ??= this.resolveCurrentLocation()?.start.cfi ?? null;
      anchorCfi = this.reflowAnchorCfi;
      waitingForPendingNavigation = false;
    }
    const activeDocs = new Set([...docs, ...this.getLoadedContentDocuments()]);
    for (const doc of activeDocs) {
      syncDocumentFontStyles(doc, css);
    }
    await Promise.all(
      [...activeDocs].map((doc) =>
        awaitDocumentFonts(
          doc,
          fontFamily,
          this.appearance?.fontSize ?? fontSize,
          DEFERRED_FONT_DECODE_BUDGET_MS,
        ),
      ),
    );
    if (!this.rendition || fontGen !== this.fontGeneration) return;
    this.layoutGeneration += 1;
    this.appliedLayoutState = null;
    this.invalidateVisualIndex();
    if (!shouldReflow) {
      this.expandActiveViews(this.rendition);
      return;
    }
    if (!this.isCurrentLocationOperation(preReflowGeneration)) {
      this.expandActiveViews(this.rendition);
      this.syncVisibleColumnLinks();
      return;
    }
    if (waitingForPendingNavigation) {
      this.expandActiveViews(this.rendition);
      this.syncVisibleColumnLinks();
      if (this.hasPendingNavigation() && this.resolveCurrentLocation()?.start.cfi) {
        this.reflowPending = true;
      }
      return;
    }
    if (!anchorCfi || this.activeTargetOperations > 0 || this.hasPendingNavigation()) {
      this.expandActiveViews(this.rendition);
      this.syncVisibleColumnLinks();
      return;
    }
    this.reflowAnchorCfi ??= anchorCfi;
    this.preserveCfi(this.reflowAnchorCfi, preReflowGeneration);
    this.syncVisibleColumnLinks();
  }

  private runInternalLightSurfaceWrite<T>(document: Document | null | undefined, fn: () => T): T {
    if (!document) return fn();
    if (this.internalLightSurfaceWriteDepth === 0) {
      this.lightSurfaceStates.get(document)?.drainMutations?.();
    }
    this.internalLightSurfaceWriteDepth += 1;
    try {
      return fn();
    } finally {
      this.lightSurfaceStates.get(document)?.drainMutations?.();
      this.internalLightSurfaceWriteDepth = Math.max(0, this.internalLightSurfaceWriteDepth - 1);
    }
  }

  private clearLightPublisherSurfaceState(document: Document | null | undefined): void {
    if (!document) return;
    const state = this.lightSurfaceStates.get(document);
    if (!state) return;
    this.lightSurfaceStates.delete(document);
    state.disconnect?.();
  }

  private isLightPublisherSurfaceStateFresh(
    document: Document | null | undefined,
    palette: ResolvedReaderPalette,
  ): boolean {
    if (!document?.defaultView) return false;
    const state = this.lightSurfaceStates.get(document);
    if (!state) return false;
    state.drainMutations?.();
    return (
      !state.dirty &&
      state.sanitized === this.sanitizedDocuments.has(document) &&
      state.paletteSignature === getLightSurfacePaletteSignature(palette)
    );
  }

  private isDocumentHardening(document: Document): boolean {
    for (const contents of this.hardeningContents) {
      if (contents.document === document) return true;
    }
    return false;
  }

  private recordLightPublisherSurfaceState(
    document: Document,
    palette: ResolvedReaderPalette,
  ): void {
    this.clearLightPublisherSurfaceState(document);
    const state: LightPublisherSurfaceState = {
      paletteSignature: getLightSurfacePaletteSignature(palette),
      sanitized: this.sanitizedDocuments.has(document),
      dirty: false,
      resyncQueued: false,
      drainMutations: null,
      disconnect: null,
    };

    const scheduleResync = () => {
      if (state.resyncQueued) return;
      state.resyncQueued = true;
      queueMicrotask(() => {
        state.resyncQueued = false;
        if (this.destroyed || !this.rendition) return;
        if (this.lightSurfaceStates.get(document) !== state) return;
        state.drainMutations?.();
        if (!state.dirty) return;
        if (this.isDocumentHardening(document)) return;
        if (!document.defaultView) {
          this.restoreLightPublisherSurfaces(document);
          return;
        }
        const publisherStyles = this.appearance?.publisherStyles !== false;
        const surfaceMode = this.appearance?.mode ?? 'light';
        if (this.colorSchemeFor(surfaceMode) !== 'light' || !publisherStyles) {
          this.restoreLightPublisherSurfaces(document);
          if (publisherStyles) {
            this.syncExcludedPublisherFontStyles(document);
          }
          return;
        }
        const nextPalette = this.resolvePalette(surfaceMode);
        this.restoreLightPublisherSurfaces(document);
        this.syncExcludedPublisherFontStyles(document);
        this.syncLightPublisherSurfaces(document, nextPalette);
      });
    };

    const markDirty = () => {
      state.dirty = true;
      scheduleResync();
    };

    const dropSavedElementStyle = (target: Node) => {
      const saved = this.savedLightInlineStyles.get(document);
      if (!saved) return;
      saved.delete(target as Element);
      if (saved.size === 0) {
        this.savedLightInlineStyles.delete(document);
      }
    };

    const cleanups: Array<() => void> = [];
    const observeTarget = document.documentElement ?? document.body;
    if (typeof MutationObserver === 'function' && observeTarget) {
      const handleRecords = (records: MutationRecord[]) => {
        if (this.internalLightSurfaceWriteDepth > 0) return;
        let mutated = false;
        const currentBody = document.body;
        for (const record of records) {
          if (record.type === 'attributes') {
            const target = record.target as Element;
            const attr = record.attributeName?.toLowerCase() ?? '';
            if (isInternalReaderStyleElement(target)) continue;
            if (attr === SAVED_TABINDEX_ATTR || attr === EXCLUDED_FONT_BUCKET_ATTR) continue;
            if (
              attr === 'tabindex' &&
              this.syncingColumnLinksDepth > 0 &&
              !documentStylesMentionTabIndex(document)
            ) {
              continue;
            }
            if (target === document.documentElement) {
              if (attr === 'style') continue;
              mutated = true;
              continue;
            }
            if (isAuthorStyleOrLinkElement(target)) {
              mutated = true;
              continue;
            }
            const inBody =
              currentBody !== null && (target === currentBody || currentBody.contains(target));
            if (attr === 'style') {
              if (inBody || this.savedLightInlineStyles.get(document)?.has(target)) {
                dropSavedElementStyle(target);
                mutated = true;
              }
              continue;
            }
            if (inBody) {
              mutated = true;
            }
          } else if (record.type === 'characterData') {
            const parent = record.target.parentElement;
            if (isInternalReaderStyleElement(parent)) continue;
            if (
              isAuthorStyleOrLinkElement(parent) ||
              (currentBody !== null && currentBody.contains(record.target))
            ) {
              mutated = true;
            }
          } else if (record.type === 'childList') {
            const target = record.target;
            if (isInternalReaderStyleElement(target)) continue;
            if (
              isAuthorStyleOrLinkElement(target) ||
              (currentBody !== null && (target === currentBody || currentBody.contains(target)))
            ) {
              mutated = true;
              continue;
            }
            for (const node of [...record.addedNodes, ...record.removedNodes]) {
              if (
                (node.nodeType === Node.ELEMENT_NODE &&
                  (node as Element).localName.toLowerCase() === 'body') ||
                nodeContainsAuthorStyleOrLink(node)
              ) {
                mutated = true;
                break;
              }
            }
          }
        }
        if (mutated) {
          markDirty();
        }
      };

      const observer = new MutationObserver(handleRecords);
      observer.observe(observeTarget, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      });
      state.drainMutations = () => {
        const pending = observer.takeRecords();
        if (pending.length > 0 && this.internalLightSurfaceWriteDepth === 0) {
          handleRecords(pending);
        }
      };
      cleanups.push(() => {
        observer.disconnect();
        state.drainMutations = null;
      });
    }

    if (typeof document.addEventListener === 'function') {
      const handleStylesheetLoad = (event: Event) => {
        if (this.internalLightSurfaceWriteDepth > 0) return;
        const target = event.target;
        if (!target || (target as Node).nodeType !== Node.ELEMENT_NODE) return;
        const element = target as Element;
        const tag = element.localName.toLowerCase();
        if (tag === 'style') {
          if (!isInternalReaderStyleElement(element)) markDirty();
          return;
        }
        if (tag === 'link' && isStylesheetLink(element)) {
          markDirty();
        }
      };
      document.addEventListener('load', handleStylesheetLoad, true);
      cleanups.push(() => {
        document.removeEventListener('load', handleStylesheetLoad, true);
      });
    }

    state.disconnect = () => {
      for (const cleanup of cleanups) cleanup();
      cleanups.length = 0;
    };
    this.lightSurfaceStates.set(document, state);
  }

  private restoreLightPublisherSurfaces(document: Document | null | undefined): void {
    if (!document) return;
    this.lightSurfaceStates.get(document)?.drainMutations?.();
    this.clearLightPublisherSurfaceState(document);
    const savedStyles = this.savedLightInlineStyles.get(document);
    if (!savedStyles) return;
    this.savedLightInlineStyles.delete(document);
    let fontInlineStyleChanged = false;
    this.runInternalLightSurfaceWrite(document, () => {
      for (const [element, style] of savedStyles) {
        const styled = element as Element & { style?: CSSStyleDeclaration };
        const prevFontFamily = styled.style?.fontFamily ?? '';
        if (style === null) element.removeAttribute('style');
        else element.setAttribute('style', style);
        const nextFontFamily = styled.style?.fontFamily ?? '';
        if (prevFontFamily !== nextFontFamily) {
          fontInlineStyleChanged = true;
        }
      }
    });
    if (fontInlineStyleChanged) {
      this.excludedPublisherFontCssCache.delete(document);
    }
  }

  private syncLightPublisherSurfaces(document: Document, palette: ResolvedReaderPalette): void {
    const win = document.defaultView;
    const body = document.body;
    if (!win || !body?.querySelectorAll) return;

    this.clearLightPublisherSurfaceState(document);

    const pageBg = parseCssColor(palette.background) ?? [255, 255, 255];
    const highlightFill = parseCssColor(palette.highlight.fill) ?? pageBg;
    const highlightOpacity = Number.parseFloat(palette.highlight['fill-opacity']) || 0.2;
    const highlightPage = blendRgb(highlightFill, pageBg, highlightOpacity);

    type SurfaceState = { bg: RgbColor; hl: RgbColor; alpha: number };
    const rootState: SurfaceState = { bg: pageBg, hl: highlightPage, alpha: 0 };
    const surfaceStates = new WeakMap<Element, SurfaceState>();
    surfaceStates.set(body, rootState);

    const savedStyles = new Map<Element, string | null>();
    const ensureSavedInlineStyle = (element: HTMLElement): void => {
      if (savedStyles.has(element)) return;
      const existing = element.getAttribute('style');
      if (existing === null || this.sanitizedDocuments.has(document)) {
        savedStyles.set(element, existing);
      } else {
        const cleaned = sanitizeCss(existing, document.baseURI);
        savedStyles.set(element, cleaned || null);
        if (cleaned) element.setAttribute('style', cleaned);
        else element.removeAttribute('style');
      }
    };

    this.runInternalLightSurfaceWrite(document, () => {
      for (const element of body.querySelectorAll<HTMLElement>('*')) {
        const tag = element.localName.toLowerCase();
        if (LIGHT_NON_SURFACE_TAGS.has(tag)) continue;
        if (element.closest('svg, img, video, canvas, audio, a[href]')) continue;

        const parentState =
          (element.parentElement && surfaceStates.get(element.parentElement)) ?? rootState;
        const computed = win.getComputedStyle(element);
        const rawBgColor = computed.backgroundColor?.trim() ?? '';
        const rawBgImage = computed.backgroundImage?.trim() ?? '';
        const parsedBg = rawBgColor ? parseCssColorWithAlpha(rawBgColor) : null;
        const hasBgImage = Boolean(rawBgImage && rawBgImage.toLowerCase() !== 'none');
        const hasGradient = hasBgImage && CSS_GRADIENT_PATTERN.test(rawBgImage);
        const gradientColor = hasGradient ? extractGradientSurfaceColor(rawBgImage) : null;
        const hasText = hasBgImage && Boolean(element.textContent?.trim());
        const remainingMaxAlpha = Math.max(
          0,
          (LIGHT_PUBLISHER_MAX_TINT_ALPHA - parentState.alpha) /
            Math.max(1e-6, 1 - parentState.alpha),
        );

        const effectiveSource = parsedBg && parsedBg.alpha > 0 ? parsedBg : gradientColor;
        let nextState = parentState;

        if (effectiveSource && effectiveSource.alpha > 0) {
          const needsTintRewrite =
            effectiveSource.alpha > remainingMaxAlpha + 1e-4 ||
            hasGradient ||
            (hasBgImage && hasText);
          if (needsTintRewrite) {
            const tint = unmixTranslucentSurfaceTint(
              effectiveSource.rgb,
              parentState.bg,
              remainingMaxAlpha,
              effectiveSource.alpha,
            );
            ensureSavedInlineStyle(element);
            element.style.setProperty('background-color', tint.css);
            element.style.setProperty('background-image', 'none');
            nextState = {
              bg: blendRgb(tint.rgb, parentState.bg, tint.alpha),
              hl: blendRgb(tint.rgb, parentState.hl, tint.alpha),
              alpha: 1 - (1 - parentState.alpha) * (1 - tint.alpha),
            };
          } else {
            nextState = {
              bg: blendRgb(effectiveSource.rgb, parentState.bg, effectiveSource.alpha),
              hl: blendRgb(effectiveSource.rgb, parentState.hl, effectiveSource.alpha),
              alpha: 1 - (1 - parentState.alpha) * (1 - effectiveSource.alpha),
            };
          }
        } else if (hasGradient || (hasBgImage && hasText)) {
          ensureSavedInlineStyle(element);
          element.style.setProperty('background-image', 'none');
        }

        surfaceStates.set(element, nextState);

        const rawFgColor = computed.color?.trim() ?? '';
        const parsedFg = rawFgColor ? parseCssColorWithAlpha(rawFgColor) : null;
        if (parsedFg && parsedFg.alpha > 0) {
          const fgOnBg =
            parsedFg.alpha < 1
              ? blendRgb(parsedFg.rgb, nextState.bg, parsedFg.alpha)
              : parsedFg.rgb;
          const fgOnHl =
            parsedFg.alpha < 1
              ? blendRgb(parsedFg.rgb, nextState.hl, parsedFg.alpha)
              : parsedFg.rgb;
          if (
            contrastRatio(fgOnBg, nextState.bg) < 4.6 ||
            contrastRatio(fgOnHl, nextState.hl) < 4.6
          ) {
            const clampedFg = clampRgbContrastAgainstSurfaces(
              parsedFg.rgb,
              [nextState.bg, nextState.hl],
              4.6,
            );
            ensureSavedInlineStyle(element);
            element.style.setProperty('color', formatHexColor(clampedFg));
          }
        }
      }
    });

    if (savedStyles.size > 0) this.savedLightInlineStyles.set(document, savedStyles);
    this.recordLightPublisherSurfaceState(document, palette);
  }

  private syncDarkDiagramSurfaces(
    document: Document,
    darkPalette: ResolvedReaderPalette,
    lightPalette: ResolvedReaderPalette,
    publisherStyles = true,
  ): void {
    const body = document.body;
    if (!body?.querySelectorAll) return;
    const svgs = body.querySelectorAll('svg');
    if (svgs.length === 0) return;
    const authorRules = collectAuthorSvgStyleRules(document, publisherStyles);
    const darkBgRgb = parseCssColor(darkPalette.background) ?? [9, 9, 11];
    const fallbackTextRgb = parseCssColor(darkPalette.text) ?? [244, 244, 245];
    const lightPlate = resolveLightDiagramPlateHex(lightPalette);
    const savedStyles = new Map<Element, string | null>();

    this.runInternalLightSurfaceWrite(document, () => {
      for (const svg of svgs) {
        if (svg.parentElement?.closest?.('svg')) continue;
        if (svg.closest(INTERACTIVE_ILLUSTRATION_ANCESTOR_SELECTOR)) continue;
        if (isDecorativeOrHiddenIllustration(svg)) continue;
        const styledSvg = svg as Element & { style?: CSSStyleDeclaration };
        const inlineBg =
          styledSvg.style?.getPropertyValue('background-color')?.trim() ||
          styledSvg.style?.getPropertyValue('background')?.trim() ||
          '';
        if (inlineBg) continue;
        if (!svgNeedsLightSurface(svg, authorRules, darkBgRgb, fallbackTextRgb, true)) continue;

        const existing = svg.getAttribute('style');
        if (existing === null || this.sanitizedDocuments.has(document)) {
          savedStyles.set(svg, existing);
        } else {
          const cleaned = sanitizeCss(existing, document.baseURI);
          savedStyles.set(svg, cleaned || null);
          if (cleaned) svg.setAttribute('style', cleaned);
          else svg.removeAttribute('style');
        }
        styledSvg.style?.setProperty('background-color', lightPlate);
        if (
          (svgUsesCurrentColor(svg) || Boolean(svg.querySelector('text:not([fill])'))) &&
          !styledSvg.style?.getPropertyValue('color')?.trim()
        ) {
          styledSvg.style?.setProperty('color', lightPalette.text, 'important');
        }
      }
    });

    if (savedStyles.size > 0) {
      this.savedLightInlineStyles.set(document, savedStyles);
    }
  }

  private getContentReadiness(contents: Contents): ContentReadiness {
    const existing = this.contentReadiness.get(contents);
    if (existing) return existing;
    let resolve: () => void = () => {};
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    const created: ContentReadiness = { promise, resolve, awaitingExpansion: false };
    this.contentReadiness.set(contents, created);
    return created;
  }

  private instrumentRenditionQueue(rendition: Rendition): void {
    const internal = rendition as unknown as {
      _display?: (...args: unknown[]) => unknown;
      q?: { enqueue?: (task: unknown, ...args: unknown[]) => Promise<unknown> };
    };
    const queue = internal.q;
    if (
      !queue ||
      typeof queue.enqueue !== 'function' ||
      typeof internal._display !== 'function' ||
      this.patchedRenditionQueues.has(queue)
    ) {
      return;
    }
    this.patchedRenditionQueues.add(queue);
    const originalEnqueue = queue.enqueue.bind(queue);
    queue.enqueue = (task: unknown, ...args: unknown[]) => {
      if (typeof task === 'function' && task === internal._display) {
        const ownedBySession = this.enqueuingAwaitedDisplay;
        const wrappedDisplayTask = (...taskArgs: unknown[]) => {
          const prevOwned = this.currentDisplayOwnedBySession;
          this.currentDisplayOwnedBySession = ownedBySession;
          try {
            return (task as (...inner: unknown[]) => unknown).apply(rendition, taskArgs);
          } finally {
            this.currentDisplayOwnedBySession = prevOwned;
          }
        };
        const queuedPromise = originalEnqueue(wrappedDisplayTask, ...args);
        if (!ownedBySession) {
          queuedPromise?.catch?.(() => {});
        }
        return queuedPromise;
      }
      return originalEnqueue(task, ...args);
    };
  }

  private installViewExpansion(rendition: Rendition): void {
    this.instrumentRenditionQueue(rendition);
    const manager = (rendition as unknown as ExpandableRendition).manager;
    if (!manager || typeof manager.createView !== 'function') return;
    if (this.expandedManagers.has(manager)) return;
    this.expandedManagers.add(manager);
    if (typeof manager.clear === 'function') {
      const clear = manager.clear.bind(manager);
      manager.clear = (...args: unknown[]) => {
        this.illustrationGeneration += 1;
        for (const abort of [...this.pendingViewWaits]) {
          abort();
        }
        return clear(...args);
      };
    }
    const createView = manager.createView.bind(manager);
    manager.createView = (...args: unknown[]) => {
      const view = createView(...args);
      if (view && typeof view === 'object') {
        this.wrapViewLifecycle(view, args[0]);
      }
      return view;
    };
  }

  private wrapViewLifecycle(view: ExpandableView, createdSection?: unknown): void {
    const createdDisplayOwned = this.currentDisplayOwnedBySession;
    let destroyed = false;
    let displayInFlight = false;
    let callerAwaitsDisplay = false;
    let viewGeneration = 0;
    let owningTurn: ReaderSession['activeTurn'] = null;
    let activeDisplaying: ExpandableRendition['displaying'] = undefined;
    let rejectDestroyed: (reason?: unknown) => void = () => {};
    const destroyedPromise = new Promise<never>((_resolve, reject) => {
      rejectDestroyed = reject;
    });
    destroyedPromise.catch(() => {});

    const recordTurnAbort = () => {
      if (!owningTurn || this.activeTurn !== owningTurn) return;
      const candidate =
        view.section ??
        (createdSection && typeof createdSection === 'object'
          ? (createdSection as ExpandableView['section'])
          : undefined);
      if (typeof candidate?.href === 'string' && candidate.href) {
        owningTurn.abortedSection = { href: candidate.href, index: candidate.index };
      }
    };

    const abortPendingDisplay = () => {
      if (destroyed) return;
      destroyed = true;
      if (!displayInFlight) return;
      recordTurnAbort();
      if (!callerAwaitsDisplay) {
        this.cancelNavigationOperation(viewGeneration, true);
        if (
          this.pendingLinkOperation &&
          !this.pendingLinkOperation.displayControlled &&
          this.pendingLinkOperation.generation === viewGeneration
        ) {
          this.pendingLinkOperation = null;
        }
      }
      const error = createAbortedViewDisplayError();
      const expandableRendition = this.rendition as unknown as ExpandableRendition | null;
      if (expandableRendition && expandableRendition.displaying === activeDisplaying) {
        expandableRendition.displaying = undefined;
      }
      if (callerAwaitsDisplay) {
        activeDisplaying?.promise?.catch?.(() => {});
        activeDisplaying?.reject?.(error);
      } else {
        activeDisplaying?.resolve?.(undefined);
      }
      rejectDestroyed(error);
    };

    if (typeof view.destroy === 'function') {
      const destroy = view.destroy.bind(view);
      view.destroy = (...args: unknown[]) => {
        abortPendingDisplay();
        if (view.contents) this.cleanupContents(view.contents);
        return destroy(...args);
      };
    }

    if (typeof view.display === 'function') {
      const display = view.display.bind(view);
      view.display = async (...args: unknown[]) => {
        owningTurn = this.activeTurn;
        callerAwaitsDisplay =
          this.currentDisplayOwnedBySession ??
          createdDisplayOwned ??
          this.displayOperationCount > 0;
        activeDisplaying = (this.rendition as unknown as ExpandableRendition | null)?.displaying;
        viewGeneration =
          (activeDisplaying && typeof activeDisplaying === 'object'
            ? this.displayingGenerations.get(activeDisplaying)
            : undefined) ??
          this.pendingNavigations[0]?.generation ??
          this.locationGeneration;
        let awaitedReadiness: ContentReadiness | undefined;
        displayInFlight = true;
        this.pendingViewWaits.add(abortPendingDisplay);
        try {
          const rawDisplayed = display(...args);
          rawDisplayed?.catch?.(() => {});
          const displayed = await Promise.race([rawDisplayed, destroyedPromise]);
          if (destroyed || !this.rendition || !view.contents) {
            recordTurnAbort();
            throw createAbortedViewDisplayError();
          }
          awaitedReadiness = this.getContentReadiness(view.contents);
          awaitedReadiness.awaitingExpansion = true;
          await Promise.race([awaitedReadiness.promise, destroyedPromise]);
          awaitedReadiness.awaitingExpansion = false;
          if (destroyed || !this.rendition || !view.contents) {
            recordTurnAbort();
            throw createAbortedViewDisplayError();
          }
          this.expandStyledView(view);
          return displayed;
        } finally {
          if (awaitedReadiness) {
            awaitedReadiness.awaitingExpansion = false;
          }
          displayInFlight = false;
          activeDisplaying = undefined;
          this.pendingViewWaits.delete(abortPendingDisplay);
        }
      };
    }
  }

  private expandStyledView(view: ExpandableView): void {
    if (!view.contents || view.displayed === false) return;
    syncDocumentWritingMode(view.contents.document);
    const manager = (this.rendition as (Rendition & { manager?: EpubManagerInternal }) | null)
      ?.manager;
    if (manager?.layout) {
      this.syncVerticalLayoutMetrics(manager.layout, manager);
    }
    const highlightView = view as unknown as EpubHighlightView;
    this.resizingViews.add(highlightView);
    try {
      (view.contents as unknown as ExpandableContents).resizeCheck?.();
      view.expand?.();
      this.invalidateVisualIndex(view.contents.document);
      view.pane?.render?.();
    } finally {
      this.resizingViews.delete(highlightView);
    }
    const state = this.contentLinkStates.get(view.contents);
    if (state) {
      state.layoutRevision += 1;
      state.hasSynced = false;
    }
    const highlightState = this.activeViews.get(highlightView);
    if (highlightState && this.isViewAlive(highlightView)) {
      this.syncViewHighlights(highlightView, highlightState, false);
    }
  }

  private invalidateSingleContentLinks(contents: Contents): void {
    this.invalidateVisualIndex(contents.document);
    const state = this.contentLinkStates.get(contents);
    if (state) {
      state.layoutRevision += 1;
      state.hasSynced = false;
    }
    if (!this.rendition || this.hardeningContents.has(contents)) return;
    if (this.contentReadiness.get(contents)?.awaitingExpansion) return;
    const views = (this.rendition as unknown as ExpandableRendition).views?.();
    if (!views || typeof views.forEach !== 'function') return;
    views.forEach((view) => {
      if (
        view &&
        typeof view === 'object' &&
        view.contents === contents &&
        view.displayed !== false
      ) {
        this.expandStyledView(view);
      }
    });
  }

  private expandActiveViews(rendition: Rendition): void {
    this.collectActiveViews();
    const expandable = rendition as unknown as ExpandableRendition & {
      manager?: EpubManagerInternal;
    };
    const views = expandable.views?.() ?? expandable.manager?.views;
    if (!views || typeof views.forEach !== 'function') {
      this.syncActiveHighlights(true);
      return;
    }
    views.forEach((view) => {
      if (view && typeof view === 'object' && view.displayed !== false) {
        this.expandStyledView(view as ExpandableView);
      }
    });
  }

  private wrapContentsDestroy(contents: Contents): void {
    if (this.wrappedDestroyContents.has(contents)) return;
    const destroyable = contents as Contents & { destroy?: (...args: unknown[]) => unknown };
    if (typeof destroyable.destroy !== 'function') return;
    this.wrappedDestroyContents.add(contents);
    const hadOwnDestroy = Object.prototype.hasOwnProperty.call(destroyable, 'destroy');
    const originalDestroy = destroyable.destroy;
    let restored = false;
    const restoreDestroy = () => {
      if (restored) return;
      restored = true;
      this.wrappedDestroyContents.delete(contents);
      if (hadOwnDestroy) {
        destroyable.destroy = originalDestroy;
      } else {
        Reflect.deleteProperty(destroyable, 'destroy');
      }
    };
    destroyable.destroy = (...args: unknown[]) => {
      this.cleanupContents(contents);
      return originalDestroy.apply(contents, args);
    };
    this.addContentCleanup(contents, restoreDestroy);
  }

  private addContentCleanup(contents: Contents, cleanup: () => void): void {
    const existing = this.contentCleanups.get(contents);
    if (existing) existing.push(cleanup);
    else this.contentCleanups.set(contents, [cleanup]);
  }

  private registerContentFocusAndLinks(contents: Contents): void {
    if (this.trackedContents.has(contents)) return;
    this.trackedContents.add(contents);
    this.bindEpubContainer(contents);
    const doc = contents.document;
    if (!doc?.addEventListener) return;

    const handleFocusIn = (event: FocusEvent) => {
      const rawTarget = event.target as Element | null;
      if (!rawTarget || rawTarget.nodeType !== 1 || rawTarget === this.aligningFocusTarget) return;
      if (rawTarget === doc.documentElement || rawTarget === doc.body) return;

      const container = this.bindEpubContainer(contents);
      this.restoreLockedScrollLeft(container);

      const focusTarget =
        (rawTarget.closest?.(
          'a[href], area[href], button, input, select, textarea, audio, video, [tabindex]',
        ) as FocusableContentElement | null) ?? (rawTarget as FocusableContentElement);
      if (focusTarget === doc.documentElement || focusTarget === doc.body) return;
      if (focusTarget.hasAttribute(ILLUSTRATION_FALLBACK_LABEL_ATTR)) {
        const { alt, caption } = extractIllustrationText(focusTarget);
        const nextLabel = alt || caption || t('reader.imageViewer.illustrationAlt');
        if (focusTarget.getAttribute('aria-label') !== nextLabel) {
          this.runInternalLightSurfaceWrite(doc, () => {
            focusTarget.setAttribute('aria-label', nextLabel);
          });
        }
      }

      const metrics = this.getViewportMetrics(contents);
      const enclosingTable = focusTarget.closest?.('table') ?? null;
      if (
        !metrics ||
        this.isElementVisibleInViewport(focusTarget, contents, metrics) ||
        (enclosingTable !== null &&
          this.isElementVisibleInViewport(enclosingTable, contents, metrics))
      ) {
        this.restoreLockedScrollLeft(container);
        return;
      }

      const cfi = this.cfiForElement(focusTarget, contents);
      if (!cfi || !this.rendition) return;
      void this.alignOffscreenFocus(cfi, focusTarget, contents);
    };

    const handleResourceLayout = (event: Event) => {
      if (!this.trackedContents.has(contents) || this.hardeningContents.has(contents)) return;
      const target = event.target;
      if (target && typeof (target as Element).tagName === 'string') {
        const element = target as Element;
        const tagName = (element.localName || element.tagName).toLowerCase();
        if (!LATE_LAYOUT_RESOURCE_TAGS.has(tagName)) return;
      } else if (target !== doc && target !== contents.window) {
        return;
      }
      this.invalidateContentLinks(contents);
    };

    const fonts = (
      doc as Document & {
        fonts?: {
          status?: string;
          ready?: PromiseLike<unknown>;
          addEventListener?: (type: string, listener: EventListener) => void;
          removeEventListener?: (type: string, listener: EventListener) => void;
        };
      }
    ).fonts;
    let fontsActive = true;
    let fontEventHandled = false;
    const handleFontLayout = () => {
      if (
        !fontsActive ||
        !this.trackedContents.has(contents) ||
        this.hardeningContents.has(contents)
      ) {
        return;
      }
      fontEventHandled = true;
      this.invalidateContentLinks(contents);
    };

    const handlePointerDown = (event: PointerEvent) => {
      this.pointerGesture = { startX: event.clientX, startY: event.clientY, moved: false };
    };
    const handlePointerMove = (event: PointerEvent) => {
      if (!this.pointerGesture || this.pointerGesture.moved) return;
      const distance = Math.hypot(
        event.clientX - this.pointerGesture.startX,
        event.clientY - this.pointerGesture.startY,
      );
      if (distance > POINTER_DRAG_THRESHOLD_PX) this.pointerGesture.moved = true;
    };
    const handleContentScroll = () => {
      this.lastContentScrollAt = Date.now();
      this.footnoteGeneration += 1;
      this.onFootnotePopover?.(null, null);
      if (!this.trackedContents.has(contents) || this.hardeningContents.has(contents)) return;
      const state = this.contentLinkStates.get(contents);
      if (state) {
        state.layoutRevision += 1;
        state.hasSynced = false;
      }
      this.syncVisibleColumnLinks();
    };

    const handleSelectionGuard = () => {
      const nonCollapsed = this.hasNonCollapsedSelection(contents);
      if (nonCollapsed || this.selectionActive) {
        if (this.touchGesture) this.touchGesture.aborted = true;
        if (this.mouseGesture) this.mouseGesture.aborted = true;
      }
      this.selectionActive = nonCollapsed;
    };

    const handleTouchCancel = () => {
      this.cancelSwipeDrag();
      this.touchGesture = null;
      this.suppressClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
    };

    const handleCaptureClick = (event: MouseEvent) => {
      this.consumeSuppressedClick(event);
    };

    const handleDragStart = () => {
      if (this.mouseGesture) {
        this.mouseGesture.aborted = true;
      }
      this.cancelMouseClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
    };

    const handleDragEnd = () => {
      this.mouseGesture = null;
      this.cancelMouseClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
    };

    const handleActivationKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.key === ' ') {
        this.mouseGesture = null;
        this.cancelMouseClickUntil = 0;
        this.suppressClickUntil = 0;
      }
    };

    this.clearDefaultLinkHandlers(contents);
    let lastKeyboardActivation: { link: HTMLElement } | null = null;
    let keyboardActivationTimer: ReturnType<typeof setTimeout> | null = null;
    let lastIllustrationKeyboardActivation: { target: FocusableContentElement } | null = null;
    let illustrationKeyboardTimer: ReturnType<typeof setTimeout> | null = null;
    const clearKeyboardActivation = () => {
      if (keyboardActivationTimer !== null) {
        clearTimeout(keyboardActivationTimer);
        keyboardActivationTimer = null;
      }
      lastKeyboardActivation = null;
    };
    const clearIllustrationKeyboardActivation = () => {
      if (illustrationKeyboardTimer !== null) {
        clearTimeout(illustrationKeyboardTimer);
        illustrationKeyboardTimer = null;
      }
      lastIllustrationKeyboardActivation = null;
    };

    const activateExternalLink = (event: Event, rawTarget: Element | null): boolean => {
      const external = rawTarget?.closest?.(EXTERNAL_LINK_SELECTOR) as HTMLElement | null;
      if (!external) return false;
      if (this.hasNonCollapsedSelection(contents)) return true;
      event.preventDefault();
      event.stopPropagation();
      this.handledLinkEvents.add(event);
      const url = parseExternalLinkUrl(external.getAttribute(EXTERNAL_LINK_ATTR));
      if (url) this.onExternalLink?.(url, external);
      return true;
    };

    const handleLinkClick = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      if (typeof event.button === 'number' && event.button !== 0) return;
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const rawTarget = event.target as Element | null;
      if (activateExternalLink(event, rawTarget)) return;
      const link = rawTarget?.closest?.(FOCUSABLE_LINK_SELECTOR) as HTMLElement | null;
      if (!link) return;
      if (this.hasNonCollapsedSelection(contents)) return;
      const href = link.getAttribute('href') ?? '';
      if (!isSafeEpubReference(href, 'link')) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (lastKeyboardActivation?.link === link && event.detail === 0) {
        clearKeyboardActivation();
        event.preventDefault();
        this.handledLinkEvents.add(event);
        return;
      }
      clearKeyboardActivation();
      event.preventDefault();
      this.handledLinkEvents.add(event);
      this.activateContentLink(link, contents, true);
    };

    const handleIllustrationClick = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      if (typeof event.button === 'number' && event.button !== 0) return;
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const rawTarget = event.target as Element | null;
      if (rawTarget?.closest?.(FOCUSABLE_LINK_SELECTOR)) return;
      const illustrationTarget = rawTarget?.closest?.(
        ILLUSTRATION_CONTROL_SELECTOR,
      ) as FocusableContentElement | null;
      if (!illustrationTarget) return;
      if (lastIllustrationKeyboardActivation?.target === illustrationTarget && event.detail === 0) {
        clearIllustrationKeyboardActivation();
        event.preventDefault();
        this.handledIllustrationEvents.add(event);
        return;
      }
      clearIllustrationKeyboardActivation();
    };

    const handleLinkKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || event.defaultPrevented || event.repeat) return;
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const rawTarget = (event.target as Element | null) ?? (doc.activeElement as Element | null);
      if (activateExternalLink(event, rawTarget)) return;
      const link = rawTarget?.closest?.(FOCUSABLE_LINK_SELECTOR) as HTMLElement | null;
      if (!link) return;
      if (this.hasNonCollapsedSelection(contents)) return;
      const href = link.getAttribute('href') ?? '';
      if (!isSafeEpubReference(href, 'link')) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      this.handledLinkEvents.add(event);
      clearKeyboardActivation();
      const token = { link };
      lastKeyboardActivation = token;
      keyboardActivationTimer = setTimeout(() => {
        if (lastKeyboardActivation === token) {
          lastKeyboardActivation = null;
          keyboardActivationTimer = null;
        }
      }, 0);
      this.activateContentLink(link, contents, true);
    };

    const handleIllustrationKeydown = (event: KeyboardEvent) => {
      if (
        (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') ||
        event.defaultPrevented
      ) {
        return;
      }
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const rawTarget = (event.target as Element | null) ?? (doc.activeElement as Element | null);
      if (rawTarget?.closest?.(FOCUSABLE_LINK_SELECTOR)) return;
      const illustrationTarget = rawTarget?.closest?.(
        ILLUSTRATION_CONTROL_SELECTOR,
      ) as FocusableContentElement | null;
      if (!illustrationTarget) return;
      if (this.hasNonCollapsedSelection(contents)) return;
      const win = contents.window ?? doc.defaultView ?? null;
      if (!isStandaloneIllustrationElement(illustrationTarget, doc, win)) return;
      event.preventDefault();
      if (event.repeat) return;
      clearIllustrationKeyboardActivation();
      const token = { target: illustrationTarget };
      lastIllustrationKeyboardActivation = token;
      illustrationKeyboardTimer = setTimeout(() => {
        if (lastIllustrationKeyboardActivation === token) {
          lastIllustrationKeyboardActivation = null;
          illustrationKeyboardTimer = null;
        }
      }, 0);
      if (this.onIllustration) {
        void this.handleIllustrationTap(illustrationTarget, contents, illustrationTarget);
      }
    };

    doc.addEventListener('click', handleCaptureClick, true);
    doc.addEventListener('click', handleLinkClick, true);
    doc.addEventListener('click', handleIllustrationClick, true);
    doc.addEventListener('dragstart', handleDragStart);
    doc.addEventListener('dragend', handleDragEnd);
    doc.addEventListener('keydown', handleActivationKeyDown, true);
    doc.addEventListener('keydown', handleLinkKeydown, true);
    doc.addEventListener('keydown', handleIllustrationKeydown, true);
    doc.addEventListener('focusin', handleFocusIn);
    doc.addEventListener('pointerdown', handlePointerDown, { passive: true });
    doc.addEventListener('pointermove', handlePointerMove, { passive: true });
    doc.addEventListener('scroll', handleContentScroll, { capture: true, passive: true });
    doc.addEventListener('selectionchange', handleSelectionGuard);
    doc.addEventListener('touchcancel', handleTouchCancel);
    doc.addEventListener('load', handleResourceLayout, true);
    doc.addEventListener('error', handleResourceLayout, true);
    if (fonts && typeof fonts.addEventListener === 'function') {
      fonts.addEventListener('loadingdone', handleFontLayout);
      fonts.addEventListener('loadingerror', handleFontLayout);
    }
    if (fonts?.status !== 'loaded' && fonts?.ready && typeof fonts.ready.then === 'function') {
      void fonts.ready.then(
        () => {
          if (!fontEventHandled) handleFontLayout();
        },
        () => {
          if (!fontEventHandled) handleFontLayout();
        },
      );
    }
    this.addContentCleanup(contents, () => {
      fontsActive = false;
      clearKeyboardActivation();
      clearIllustrationKeyboardActivation();
      doc.removeEventListener('click', handleCaptureClick, true);
      doc.removeEventListener('click', handleLinkClick, true);
      doc.removeEventListener('click', handleIllustrationClick, true);
      doc.removeEventListener('dragstart', handleDragStart);
      doc.removeEventListener('dragend', handleDragEnd);
      doc.removeEventListener('keydown', handleActivationKeyDown, true);
      doc.removeEventListener('keydown', handleLinkKeydown, true);
      doc.removeEventListener('keydown', handleIllustrationKeydown, true);
      doc.removeEventListener('focusin', handleFocusIn);
      doc.removeEventListener('pointerdown', handlePointerDown);
      doc.removeEventListener('pointermove', handlePointerMove);
      doc.removeEventListener('scroll', handleContentScroll, true);
      doc.removeEventListener('selectionchange', handleSelectionGuard);
      doc.removeEventListener('touchcancel', handleTouchCancel);
      doc.removeEventListener('load', handleResourceLayout, true);
      doc.removeEventListener('error', handleResourceLayout, true);
      if (fonts && typeof fonts.removeEventListener === 'function') {
        fonts.removeEventListener('loadingdone', handleFontLayout);
        fonts.removeEventListener('loadingerror', handleFontLayout);
      }
    });
  }

  private consumeSuppressedClick(event?: Partial<Event> | null): boolean {
    if (event && typeof event === 'object' && this.suppressedClicks.has(event)) {
      event.preventDefault?.();
      event.stopPropagation?.();
      event.stopImmediatePropagation?.();
      return true;
    }
    const now = Date.now();
    const draggedMouse =
      now < this.cancelMouseClickUntil ||
      Boolean(this.mouseGesture?.aborted) ||
      (this.mouseGesture?.maxTravel ?? 0) > POINTER_DRAG_SLOP_PX;
    this.cancelMouseClickUntil = 0;
    this.mouseGesture = null;
    if (now >= this.suppressClickUntil && !draggedMouse) {
      return false;
    }
    if (event && typeof event === 'object') {
      this.suppressedClicks.add(event);
    }
    event?.preventDefault?.();
    event?.stopPropagation?.();
    event?.stopImmediatePropagation?.();
    return true;
  }

  private hasNonCollapsedSelection(contents?: Contents): boolean {
    const selection = contents?.window?.getSelection?.();
    return Boolean(selection && !selection.isCollapsed);
  }

  private updateSwipeDrag(
    gesture: NonNullable<ReaderSession['touchGesture']>,
    deltaX: number,
    deltaY: number,
    contents: Contents | undefined,
  ): void {
    if (!this.onSwipeDrag) return;
    if (gesture.aborted || this.isScrolledFlow() || this.contentAxis(contents) !== 'horizontal') {
      this.cancelSwipeDrag();
      return;
    }
    if (!gesture.dragging) {
      const absX = Math.abs(deltaX);
      if (absX <= POINTER_DRAG_SLOP_PX || absX <= SWIPE_DIRECTION_RATIO * Math.abs(deltaY)) {
        return;
      }
      gesture.dragging = true;
    }
    this.onSwipeDrag({ phase: 'move', deltaX });
  }

  private getEventViewportPoint(
    point: { clientX?: number; clientY?: number; screenX?: number; screenY?: number },
    contents?: Contents,
  ): { x: number; y: number } | null {
    const rawX = point.clientX ?? point.screenX;
    const rawY = point.clientY ?? point.screenY ?? 0;
    if (typeof rawX !== 'number' || !Number.isFinite(rawX) || !Number.isFinite(rawY)) {
      return null;
    }
    const frame = contents?.window?.frameElement as HTMLElement | null | undefined;
    if (frame && typeof frame.getBoundingClientRect === 'function') {
      const rect = frame.getBoundingClientRect();
      return { x: rect.left + rawX, y: rect.top + rawY };
    }
    return { x: rawX, y: rawY };
  }

  private isScrollbarClick(event: MouseEvent, target: Element | null): boolean {
    const candidate = (target?.closest?.('table, pre') ?? target) as HTMLElement | null;
    if (!candidate || typeof candidate.getBoundingClientRect !== 'function') return false;
    const clientWidth = candidate.clientWidth || 0;
    const clientHeight = candidate.clientHeight || 0;
    if (clientWidth <= 0 && clientHeight <= 0) return false;
    const hasHorizontalScrollbar = clientWidth > 0 && candidate.scrollWidth > clientWidth;
    const hasVerticalScrollbar = clientHeight > 0 && candidate.scrollHeight > clientHeight;
    if (!hasHorizontalScrollbar && !hasVerticalScrollbar) return false;
    const rect = candidate.getBoundingClientRect();
    const offsetX = event.clientX - rect.left;
    const offsetY = event.clientY - rect.top;
    return (
      (hasVerticalScrollbar && offsetX >= clientWidth) ||
      (hasHorizontalScrollbar && offsetY >= clientHeight)
    );
  }

  private syncViewExpansion(view?: {
    displayed?: boolean;
    expand?: ((force?: boolean) => void) | undefined;
    width?: (() => unknown) | undefined;
  }): void {
    if (!view || view.displayed === false || typeof view.expand !== 'function') return;
    const before = typeof view.width === 'function' ? Number(view.width()) : undefined;
    this.displayOperationCount += 1;
    try {
      view.expand();
      const after = typeof view.width === 'function' ? Number(view.width()) : undefined;
      if (before !== undefined && after !== undefined && before !== after) {
        const viewContents = (view as { contents?: Contents }).contents;
        const linkState = viewContents ? this.contentLinkStates.get(viewContents) : undefined;
        if (linkState) {
          linkState.layoutRevision += 1;
          linkState.hasSynced = false;
        }
        (
          this.rendition as (Rendition & { reportLocation?: () => void }) | null
        )?.reportLocation?.();
      }
    } finally {
      this.syncScrollLock();
      this.displayOperationCount = Math.max(0, this.displayOperationCount - 1);
    }
  }

  private async handleIllustrationTap(
    element: Element,
    contents: Contents,
    opener: FocusableTarget | null,
  ): Promise<void> {
    const generation = ++this.illustrationGeneration;
    const wasConnected = element.isConnected;
    let contentsUnloaded = false;
    const invalidateOnUnload = () => {
      contentsUnloaded = true;
      if (this.illustrationGeneration === generation) {
        this.illustrationGeneration += 1;
      }
    };
    this.addContentCleanup(contents, invalidateOnUnload);
    let illustration: ReaderIllustration | null;
    try {
      illustration = await this.extractIllustration(element, contents);
    } finally {
      const cleanups = this.contentCleanups.get(contents);
      if (cleanups) {
        const idx = cleanups.indexOf(invalidateOnUnload);
        if (idx >= 0) cleanups.splice(idx, 1);
        if (cleanups.length === 0) this.contentCleanups.delete(contents);
      }
    }
    if (!illustration) return;
    if (
      generation !== this.illustrationGeneration ||
      contentsUnloaded ||
      (wasConnected && !element.isConnected) ||
      !this.rendition ||
      !this.onIllustration
    ) {
      if (illustration.revokeOnClose && illustration.src.startsWith('blob:')) {
        URL.revokeObjectURL(illustration.src);
      }
      return;
    }
    this.onIllustration(illustration, opener);
  }

  private async extractIllustration(
    element: Element,
    contents: Contents,
  ): Promise<ReaderIllustration | null> {
    const doc = contents.document ?? element.ownerDocument;
    const win = contents.window ?? doc?.defaultView ?? null;
    if (!doc) return null;
    const fallbackLanguage = resolveBookPrimaryLanguage(this.book as unknown as EpubBookLike);

    if (element.localName === 'img') {
      const img = element as HTMLImageElement;
      if (isDecorativeOrHiddenIllustration(img)) return null;
      const rawSrc = img.getAttribute('src')?.trim() ?? '';
      const currentSrc = img.currentSrc?.trim() || '';
      const chosen = currentSrc || rawSrc;
      if (!chosen) return null;
      const safeData = SAFE_DATA_IMAGE.test(chosen);
      const safeLocal =
        !safeData &&
        isSafeEpubReference(rawSrc || chosen, 'resource') &&
        isLocalContentUrl(chosen, doc, win);
      if (!safeData && !safeLocal) return null;
      const resolvedSrc = safeData
        ? chosen
        : new URL(chosen, resolveDocumentBaseUri(doc, win)).href;
      const rect =
        typeof img.getBoundingClientRect === 'function' ? img.getBoundingClientRect() : null;
      const attrWidth = parseSvgPixelAttribute(img.getAttribute('width'));
      const attrHeight = parseSvgPixelAttribute(img.getAttribute('height'));
      const naturalWidth = Math.max(
        1,
        Math.round(img.naturalWidth || attrWidth || rect?.width || 800),
      );
      const naturalHeight = Math.max(
        1,
        Math.round(img.naturalHeight || attrHeight || rect?.height || 600),
      );
      const textMetadata = extractIllustrationText(img, fallbackLanguage);
      const isDarkMode = this.appearance?.mode === 'dark';
      return {
        src: resolvedSrc,
        ...textMetadata,
        naturalWidth,
        naturalHeight,
        revokeOnClose: false,
        ...(isDarkMode ? { preferLightSurface: true } : {}),
      };
    }

    if (element.localName === 'svg') {
      let rootSvg = element;
      while (rootSvg.parentElement?.closest?.('svg')) {
        rootSvg = rootSvg.parentElement.closest('svg')!;
      }
      if (isDecorativeOrHiddenIllustration(rootSvg)) return null;
      const { naturalWidth, naturalHeight } = measureSvgDimensions(rootSvg);
      const textMetadata = extractIllustrationText(rootSvg, fallbackLanguage);
      const mode = this.appearance?.mode ?? 'light';
      const publisherStyles = this.appearance?.publisherStyles !== false;
      const palette = this.resolvePalette(mode);
      let rootSvgColor = palette.text;
      if (
        this.colorSchemeFor(mode) === 'light' &&
        publisherStyles &&
        win &&
        typeof win.getComputedStyle === 'function'
      ) {
        const computedColor = parseCssColor(win.getComputedStyle(rootSvg).color ?? '');
        const bgRgb = parseCssColor(palette.background);
        if (computedColor && bgRgb) {
          rootSvgColor = formatHexColor(clampRgbContrast(computedColor, bgRgb, 3.1));
        }
      }

      const isDarkMode = mode === 'dark';
      const authorSvgRules = collectAuthorSvgStyleRules(doc, publisherStyles);
      const darkBgRgb = parseCssColor(palette.background) ?? ([9, 9, 11] as RgbColor);
      const savedDocStyles = this.savedLightInlineStyles.get(doc);
      const hadSyntheticPlate = Boolean(savedDocStyles?.has(rootSvg));

      const scratchDoc = new DOMParser().parseFromString(
        '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body></body></html>',
        'application/xhtml+xml',
      );
      const clonedSvg = scratchDoc.importNode(rootSvg, true) as Element;
      if (rootSvg.hasAttribute(ILLUSTRATION_CONTROL_ATTR)) {
        if (clonedSvg.getAttribute('role') === 'button') {
          clonedSvg.removeAttribute('role');
        }
        clonedSvg.removeAttribute('aria-haspopup');
        clonedSvg.removeAttribute('tabindex');
        clonedSvg.removeAttribute(SAVED_TABINDEX_ATTR);
        clonedSvg.removeAttribute(ILLUSTRATION_CONTROL_ATTR);
        if (rootSvg.hasAttribute(ILLUSTRATION_FALLBACK_LABEL_ATTR)) {
          clonedSvg.removeAttribute('aria-label');
          clonedSvg.removeAttribute(ILLUSTRATION_FALLBACK_LABEL_ATTR);
        }
        if (clonedSvg.hasAttribute(SAVED_FOCUSABLE_ATTR)) {
          const savedFocusable = clonedSvg.getAttribute(SAVED_FOCUSABLE_ATTR) ?? '';
          clonedSvg.removeAttribute(SAVED_FOCUSABLE_ATTR);
          if (savedFocusable === '') clonedSvg.removeAttribute('focusable');
          else clonedSvg.setAttribute('focusable', savedFocusable);
        }
      }
      if (hadSyntheticPlate && savedDocStyles) {
        const originalRootStyle = savedDocStyles.get(rootSvg) ?? null;
        if (originalRootStyle === null) clonedSvg.removeAttribute('style');
        else clonedSvg.setAttribute('style', originalRootStyle);
      }

      const prePlateTextRgb =
        parseCssColor(rootSvgColor) ??
        (isDarkMode ? ([244, 244, 245] as RgbColor) : ([17, 24, 39] as RgbColor));
      const preferLightSurface = isDarkMode
        ? hadSyntheticPlate ||
          svgNeedsLightSurface(clonedSvg, authorSvgRules, darkBgRgb, prePlateTextRgb, true)
        : false;
      if (preferLightSurface) {
        rootSvgColor = this.resolvePalette('light').text;
      }
      const fallbackTextRgb = parseCssColor(rootSvgColor) ?? prePlateTextRgb;

      const sourceNodes = [rootSvg, ...rootSvg.querySelectorAll('*')];
      const clonedNodes = [clonedSvg, ...clonedSvg.querySelectorAll('*')];
      const resolvedNodeColors = new WeakMap<Element, string>();
      for (let idx = 0; idx < sourceNodes.length; idx += 1) {
        const dstNode = clonedNodes[idx];
        if (!dstNode) continue;
        const resolvedRgb = resolveSvgElementColor(
          dstNode,
          clonedSvg,
          authorSvgRules,
          fallbackTextRgb,
          isDarkMode,
        );
        resolvedNodeColors.set(dstNode, formatHexColor(resolvedRgb));
      }
      const rootResolvedColor =
        resolvedNodeColors.get(clonedSvg) ?? formatHexColor(fallbackTextRgb);

      clonedSvg.querySelectorAll('foreignObject').forEach((node) => node.remove());
      for (const node of [clonedSvg, ...clonedSvg.querySelectorAll('*')]) {
        const resolvedHex = resolvedNodeColors.get(node) ?? rootResolvedColor;
        for (const attr of SVG_CURRENT_COLOR_ATTRS) {
          const rawAttr = node.getAttribute(attr);
          if (rawAttr && /^currentcolor$/i.test(rawAttr.trim())) {
            node.setAttribute(attr, resolvedHex);
          }
        }
        const rawStyle = node.getAttribute('style');
        if (rawStyle && /\bcurrentcolor\b/i.test(rawStyle)) {
          node.setAttribute('style', rawStyle.replace(/\bcurrentcolor\b/gi, resolvedHex));
        }
        if (
          node.localName.toLowerCase() === 'style' &&
          node.textContent &&
          /\bcurrentcolor\b/i.test(node.textContent)
        ) {
          node.textContent = node.textContent.replace(/\bcurrentcolor\b/gi, rootResolvedColor);
        }
      }

      const embeddedCssBlocks: string[] = [];
      if (isDarkMode && clonedSvg.querySelector('text:not([fill])')) {
        embeddedCssBlocks.push(':where(text:not([fill])) { fill: currentColor; }');
      }
      if (publisherStyles) {
        for (const styleNode of doc.querySelectorAll('style')) {
          if (rootSvg.contains(styleNode)) continue;
          if (
            styleNode.id.startsWith(EPUBJS_THEME_STYLE_PREFIX) ||
            styleNode.hasAttribute(FONT_STYLE_ATTR)
          ) {
            continue;
          }
          if ((styleNode as HTMLStyleElement).disabled) continue;
          const rawMedia = (styleNode.getAttribute('media') ?? '').trim();
          if (rawMedia.toLowerCase() === 'not all') continue;
          const cssText = styleNode.textContent?.trim() ?? '';
          if (!cssText) continue;
          const matchedCss = filterCssRulesForSvg(cssText, clonedSvg);
          if (!matchedCss) continue;
          embeddedCssBlocks.push(
            rawMedia && rawMedia.toLowerCase() !== 'all'
              ? `@media ${rawMedia} {\n${matchedCss}\n}`
              : matchedCss,
          );
        }
      }
      if (embeddedCssBlocks.length > 0) {
        let insertBeforeNode: Element | null = clonedSvg.firstElementChild;
        while (
          insertBeforeNode &&
          (insertBeforeNode.localName === 'title' || insertBeforeNode.localName === 'desc')
        ) {
          insertBeforeNode = insertBeforeNode.nextElementSibling;
        }
        for (const cssBlock of embeddedCssBlocks) {
          const svgStyle = scratchDoc.createElementNS(SVG_NAMESPACE, 'style');
          svgStyle.textContent = cssBlock;
          clonedSvg.insertBefore(svgStyle, insertBeforeNode);
        }
      }

      const preStyledSvg = clonedSvg as Element & { style?: CSSStyleDeclaration };
      preStyledSvg.style?.removeProperty('max-width');
      preStyledSvg.style?.removeProperty('max-height');
      preStyledSvg.style?.removeProperty('color');
      if (preStyledSvg.style && typeof preStyledSvg.style.setProperty === 'function') {
        preStyledSvg.style.setProperty('color', rootSvgColor);
      } else {
        const prevStyle = clonedSvg.getAttribute('style')?.trim() ?? '';
        const sep = prevStyle && !prevStyle.endsWith(';') ? '; ' : prevStyle ? ' ' : '';
        clonedSvg.setAttribute('style', `${prevStyle}${sep}color: ${rootSvgColor};`);
      }

      scratchDoc.body.appendChild(clonedSvg);
      await sanitizeEpubDocument(scratchDoc, this.stylesheetCache);
      await inlineLocalSvgImages(clonedSvg, doc, win);

      if (clonedSvg.namespaceURI !== SVG_NAMESPACE && !clonedSvg.hasAttribute('xmlns')) {
        clonedSvg.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns', SVG_NAMESPACE);
      }
      const hasXlinkHref =
        clonedSvg.hasAttribute('xlink:href') ||
        [...clonedSvg.querySelectorAll('*')].some((node) => node.hasAttribute('xlink:href'));
      if (!clonedSvg.hasAttribute('xmlns:xlink') && hasXlinkHref) {
        clonedSvg.setAttributeNS(
          'http://www.w3.org/2000/xmlns/',
          'xmlns:xlink',
          'http://www.w3.org/1999/xlink',
        );
      }
      if (!clonedSvg.hasAttribute('viewBox')) {
        clonedSvg.setAttribute('viewBox', `0 0 ${naturalWidth} ${naturalHeight}`);
      }
      clonedSvg.setAttribute('width', String(naturalWidth));
      clonedSvg.setAttribute('height', String(naturalHeight));
      const styledSvg = clonedSvg as Element & { style?: CSSStyleDeclaration };
      styledSvg.style?.removeProperty('max-width');
      styledSvg.style?.removeProperty('max-height');

      const serialized = new XMLSerializer().serializeToString(clonedSvg);
      const blob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
      const src = URL.createObjectURL(blob);
      return {
        src,
        ...textMetadata,
        naturalWidth,
        naturalHeight,
        revokeOnClose: true,
        ...(isDarkMode ? { preferLightSurface } : {}),
      };
    }

    return null;
  }

  private cleanupContents(contents: Contents): void {
    this.unloadedContents.add(contents);
    this.invalidateTextNodeCache(contents.document);
    this.contentReadiness.get(contents)?.resolve();
    this.contentReadiness.delete(contents);
    this.restoreLightPublisherSurfaces(contents.document);
    this.clearExcludedPublisherFontStyles(contents.document);
    const cleanups = this.contentCleanups.get(contents);
    if (cleanups) {
      this.contentCleanups.delete(contents);
      for (const cleanup of [...cleanups]) cleanup();
    }
    const linkState = this.contentLinkStates.get(contents);
    if (linkState) {
      for (const link of linkState.links) {
        this.restoreSavedTabIndex(link);
      }
      this.contentLinkStates.delete(contents);
    }
    this.hardeningContents.delete(contents);
    this.trackedContents.delete(contents);
  }

  private disableOffscreenLink(element: FocusableContentElement): void {
    this.runInternalLightSurfaceWrite(element.ownerDocument, () => {
      if (!element.hasAttribute(SAVED_TABINDEX_ATTR)) {
        element.setAttribute(SAVED_TABINDEX_ATTR, element.getAttribute('tabindex') ?? '');
      }
      if (element.getAttribute('tabindex') !== '-1') {
        element.setAttribute('tabindex', '-1');
      }
    });
  }

  private restoreSavedTabIndex(element: FocusableContentElement): void {
    if (!element.hasAttribute(SAVED_TABINDEX_ATTR)) return;
    this.runInternalLightSurfaceWrite(element.ownerDocument, () => {
      const saved = element.getAttribute(SAVED_TABINDEX_ATTR) ?? '';
      element.removeAttribute(SAVED_TABINDEX_ATTR);
      if (saved === '') element.removeAttribute('tabindex');
      else element.setAttribute('tabindex', saved);
    });
  }

  private syncIllustrationFallbackLabels(state: ContentLinkState, fallbackLabel: string): void {
    for (let i = 0; i < state.links.length; i += 1) {
      const element = state.links[i]!;
      if (!element.hasAttribute(ILLUSTRATION_FALLBACK_LABEL_ATTR)) continue;
      const { alt, caption } = extractIllustrationText(element);
      const nextLabel = alt || caption || fallbackLabel;
      if (element.getAttribute('aria-label') !== nextLabel) {
        this.runInternalLightSurfaceWrite(element.ownerDocument, () => {
          element.setAttribute('aria-label', nextLabel);
        });
      }
    }
  }

  private getOrCreateContentLinkState(
    contents: Contents,
    bucketWidth = 0,
  ): ContentLinkState | null {
    if (this.hardeningContents.has(contents)) return null;
    const doc = contents.document;
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    let state = this.contentLinkStates.get(contents);
    if (!state) {
      const queried = doc.querySelectorAll<FocusableContentElement>(FOCUSABLE_CONTENT_SELECTOR);
      const links: FocusableContentElement[] = [];
      for (let i = 0; i < queried.length; i += 1) {
        const link = queried[i];
        if (link) links.push(link);
      }
      state = {
        links,
        visibleLinks: new Set(),
        buckets: new Map(),
        wideLinks: [],
        bucketWidth,
        bucketAxis: 'x',
        syncedIllustrationFallback: t('reader.imageViewer.illustrationAlt'),
        layoutRevision: 0,
        indexed: false,
        indexedLayoutGeneration: -1,
        indexedLayoutRevision: -1,
        indexedFrameWidth: -1,
        indexedFrameHeight: -1,
        indexedViewportWidth: -1,
        indexedViewportHeight: -1,
        hasSynced: false,
        syncedLayoutGeneration: -1,
        syncedLayoutRevision: -1,
        syncedFrameWidth: -1,
        syncedFrameHeight: -1,
        syncedViewportWidth: -1,
        syncedViewportHeight: -1,
        syncedFrameOffsetLeft: Number.NaN,
        syncedFrameOffsetTop: Number.NaN,
        syncedScrollLeft: Number.NaN,
        syncedScrollTop: Number.NaN,
      };
      this.contentLinkStates.set(contents, state);
    }
    return state;
  }

  private syncContentsVisibleColumnLinks(contents: Contents): void {
    if (this.hardeningContents.has(contents)) return;
    const doc = contents.document;
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    const metrics = this.getViewportMetrics(contents);
    if (!metrics) return;

    const currentFallback = t('reader.imageViewer.illustrationAlt');
    let state = this.contentLinkStates.get(contents);
    if (
      state?.hasSynced &&
      state.syncedIllustrationFallback === currentFallback &&
      state.syncedLayoutGeneration === this.layoutGeneration &&
      state.syncedLayoutRevision === state.layoutRevision &&
      state.syncedFrameWidth === metrics.frameWidth &&
      state.syncedFrameHeight === metrics.frameHeight &&
      state.syncedViewportWidth === metrics.viewportWidth &&
      state.syncedViewportHeight === metrics.viewportHeight &&
      state.syncedFrameOffsetLeft === metrics.frameOffsetLeft &&
      state.syncedFrameOffsetTop === metrics.frameOffsetTop &&
      state.syncedScrollLeft === metrics.scrollLeft &&
      state.syncedScrollTop === metrics.scrollTop
    ) {
      return;
    }

    state = this.getOrCreateContentLinkState(contents, metrics.viewportWidth) ?? undefined;
    if (!state) return;

    const desiredAxis: 'x' | 'y' = this.isScrolledFlow() && metrics.viewportHeight > 0 ? 'y' : 'x';
    const needsReindex =
      !state.indexed ||
      state.bucketAxis !== desiredAxis ||
      state.indexedLayoutGeneration !== this.layoutGeneration ||
      state.indexedLayoutRevision !== state.layoutRevision ||
      state.indexedFrameWidth !== metrics.frameWidth ||
      state.indexedFrameHeight !== metrics.frameHeight ||
      state.indexedViewportWidth !== metrics.viewportWidth ||
      state.indexedViewportHeight !== metrics.viewportHeight;

    this.syncingColumnLinksDepth += 1;
    try {
      const fallbackChanged = state.syncedIllustrationFallback !== currentFallback;
      state.syncedIllustrationFallback = currentFallback;
      if (fallbackChanged) {
        this.syncIllustrationFallbackLabels(state, currentFallback);
      }

      if (needsReindex) {
        const initialMeasurement = !state.indexed;
        this.indexContentLinks(state, metrics, initialMeasurement);
        if (initialMeasurement) {
          this.recordSyncedLinkMetrics(state, metrics);
          this.sectionTextNodeCache.get(doc)?.drainMutations?.();
          return;
        }
      }

      const nextVisible = this.collectVisibleBucketLinks(state, metrics);
      for (const link of state.visibleLinks) {
        if (!nextVisible.has(link)) {
          this.disableOffscreenLink(link);
        }
      }
      for (const link of nextVisible) {
        if (!state.visibleLinks.has(link)) {
          this.restoreSavedTabIndex(link);
        }
      }
      state.visibleLinks = nextVisible;
      this.recordSyncedLinkMetrics(state, metrics);
      this.sectionTextNodeCache.get(doc)?.drainMutations?.();
    } finally {
      this.syncingColumnLinksDepth = Math.max(0, this.syncingColumnLinksDepth - 1);
    }
  }

  private indexContentLinks(
    state: ContentLinkState,
    metrics: ViewportMetrics,
    initialMeasurement: boolean,
  ): void {
    const useVerticalBuckets = this.isScrolledFlow() && metrics.viewportHeight > 0;
    const bucketSize = useVerticalBuckets ? metrics.viewportHeight : metrics.viewportWidth;
    state.buckets.clear();
    state.wideLinks.length = 0;
    state.bucketWidth = bucketSize;
    state.bucketAxis = useVerticalBuckets ? 'y' : 'x';
    if (initialMeasurement) state.visibleLinks.clear();

    for (let i = 0; i < state.links.length; i += 1) {
      const link = state.links[i]!;
      const rects = this.getElementRects(link);
      if (rects.length > 0) {
        const entry: IndexedLink = { link, rects };
        let placedWide = false;
        for (let r = 0; r < rects.length; r += 1) {
          const rect = rects[r]!;
          const startCoord = useVerticalBuckets ? rect.top : rect.left;
          const endCoord = useVerticalBuckets ? rect.bottom : rect.right;
          if (!Number.isFinite(startCoord) || !Number.isFinite(endCoord)) continue;
          const startBucket = Math.floor(startCoord / bucketSize);
          const endBucket =
            endCoord > startCoord ? Math.ceil(endCoord / bucketSize) - 1 : startBucket;
          if (endBucket - startBucket > MAX_LINK_BUCKET_SPAN) {
            if (!placedWide) {
              state.wideLinks.push(entry);
              placedWide = true;
            }
            continue;
          }
          for (let bucket = startBucket; bucket <= endBucket; bucket += 1) {
            let bucketEntries = state.buckets.get(bucket);
            if (!bucketEntries) {
              bucketEntries = [entry];
              state.buckets.set(bucket, bucketEntries);
            } else if (bucketEntries[bucketEntries.length - 1] !== entry) {
              bucketEntries.push(entry);
            }
          }
        }
      }

      if (initialMeasurement) {
        if (this.areRectsVisibleInViewport(rects, metrics)) {
          state.visibleLinks.add(link);
          this.restoreSavedTabIndex(link);
        } else {
          this.disableOffscreenLink(link);
        }
      }
    }

    state.indexed = true;
    state.indexedLayoutGeneration = this.layoutGeneration;
    state.indexedLayoutRevision = state.layoutRevision;
    state.indexedFrameWidth = metrics.frameWidth;
    state.indexedFrameHeight = metrics.frameHeight;
    state.indexedViewportWidth = metrics.viewportWidth;
    state.indexedViewportHeight = metrics.viewportHeight;
  }

  private collectVisibleBucketLinks(
    state: ContentLinkState,
    metrics: ViewportMetrics,
  ): Set<FocusableContentElement> {
    const nextVisible = new Set<FocusableContentElement>();
    const useVerticalBuckets = state.bucketAxis === 'y';
    const frameOffset = useVerticalBuckets ? metrics.frameOffsetTop : metrics.frameOffsetLeft;
    const viewportExtent = useVerticalBuckets ? metrics.viewportHeight : metrics.viewportWidth;
    const edgeA = -frameOffset + VIEWPORT_RECT_EPSILON;
    const edgeB = -frameOffset + viewportExtent - VIEWPORT_RECT_EPSILON;
    const minCoord = Math.min(edgeA, edgeB);
    const maxCoord = Math.max(edgeA, edgeB);
    const startBucket = Math.floor(minCoord / state.bucketWidth);
    const endBucket =
      maxCoord > minCoord ? Math.ceil(maxCoord / state.bucketWidth) - 1 : startBucket;

    for (let bucket = startBucket; bucket <= endBucket; bucket += 1) {
      const entries = state.buckets.get(bucket);
      if (!entries) continue;
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (nextVisible.has(entry.link)) continue;
        if (this.areRectsVisibleInViewport(entry.rects, metrics)) {
          nextVisible.add(entry.link);
        }
      }
    }

    for (let i = 0; i < state.wideLinks.length; i += 1) {
      const entry = state.wideLinks[i]!;
      if (nextVisible.has(entry.link)) continue;
      if (this.areRectsVisibleInViewport(entry.rects, metrics)) {
        nextVisible.add(entry.link);
      }
    }

    return nextVisible;
  }

  private recordSyncedLinkMetrics(state: ContentLinkState, metrics: ViewportMetrics): void {
    state.hasSynced = true;
    state.syncedLayoutGeneration = this.layoutGeneration;
    state.syncedLayoutRevision = state.layoutRevision;
    state.syncedFrameWidth = metrics.frameWidth;
    state.syncedFrameHeight = metrics.frameHeight;
    state.syncedViewportWidth = metrics.viewportWidth;
    state.syncedViewportHeight = metrics.viewportHeight;
    state.syncedFrameOffsetLeft = metrics.frameOffsetLeft;
    state.syncedFrameOffsetTop = metrics.frameOffsetTop;
    state.syncedScrollLeft = metrics.scrollLeft;
    state.syncedScrollTop = metrics.scrollTop;
  }

  private cfiForElement(element: Element, contents: Contents): string | null {
    try {
      const range = contents.document.createRange();
      if (element.firstChild) {
        range.selectNodeContents(element);
      } else {
        range.selectNode(element);
      }
      const cfi = contents.cfiFromRange(range);
      if (cfi) return cfi;
    } catch {
      // Fall back to node CFI when element contents cannot form a range.
    }
    try {
      return contents.cfiFromNode?.(element) ?? null;
    } catch {
      return null;
    }
  }

  private async alignOffscreenFocus(
    cfi: string,
    element: FocusableContentElement,
    contents: Contents,
  ): Promise<void> {
    if (!this.rendition) return;
    try {
      const pending = this.navigateToTarget(cfi, false, 'page', cfi);
      const generation = this.locationGeneration;
      if (!(await pending) || !this.isCurrentLocationOperation(generation)) return;
      this.syncViewportScrollAndLinks(contents);
      const frame = contents.window?.frameElement as HTMLElement | null | undefined;
      const hostDoc = frame?.ownerDocument;
      const hostActive = hostDoc?.activeElement;
      if (
        hostActive &&
        hostActive !== frame &&
        hostActive !== hostDoc?.body &&
        hostActive !== hostDoc?.documentElement
      ) {
        return;
      }
      if (element.isConnected && contents.document?.activeElement !== element) {
        this.aligningFocusTarget = element;
        try {
          element.focus({ preventScroll: true });
        } finally {
          this.aligningFocusTarget = null;
        }
      }
    } catch {
      // Ignore canceled or stale focus alignment when switching chapters.
    }
  }

  private bindEpubContainer(contents?: Contents): HTMLElement | null {
    const frameContainer = contents?.window?.frameElement?.closest?.(
      '.epub-container',
    ) as HTMLElement | null;
    const queriedContainer =
      frameContainer ?? this.viewportTarget?.querySelector<HTMLElement>('.epub-container') ?? null;
    if (queriedContainer && queriedContainer !== this.epubContainer) {
      this.epubContainer?.removeEventListener('scroll', this.handleContainerScroll);
      this.epubContainer = queriedContainer;
      this.lockedScrollLeft = queriedContainer.scrollLeft;
      this.lockedScrollTop = queriedContainer.scrollTop;
      queriedContainer.addEventListener('scroll', this.handleContainerScroll);
    }
    if (this.epubContainer) {
      if (this.isScrolledFlow()) {
        if (this.epubContainer.getAttribute('tabindex') !== '0') {
          this.epubContainer.setAttribute('tabindex', '0');
        }
      } else if (this.epubContainer.hasAttribute('tabindex')) {
        this.epubContainer.removeAttribute('tabindex');
      }
    }
    return this.epubContainer;
  }

  private syncScrollLock(contents?: Contents): void {
    const container = this.bindEpubContainer(contents);
    if (container) {
      this.lockedScrollLeft = container.scrollLeft;
      this.lockedScrollTop = container.scrollTop;
    }
  }

  private syncViewportScrollAndLinks(contents?: Contents): void {
    this.syncScrollLock(contents);
    this.syncVisibleColumnLinks();
  }

  private finishDisplayOperation(flushPreReflow = false): void {
    this.syncScrollLock();
    this.displayOperationCount = Math.max(0, this.displayOperationCount - 1);
    if (flushPreReflow) this.flushPreReflowCaptures();
    this.syncVisibleColumnLinks();
  }

  private restoreLockedScrollLeft(container: HTMLElement | null): void {
    if (this.isScrolledFlow()) return;
    if (container && !this.isProgrammaticScrollAllowed()) {
      if (container.scrollLeft !== this.lockedScrollLeft) {
        container.scrollLeft = this.lockedScrollLeft;
      }
      if (container.scrollTop !== this.lockedScrollTop) {
        container.scrollTop = this.lockedScrollTop;
      }
    }
  }

  private isProgrammaticScrollAllowed(): boolean {
    const displaying = (this.rendition as unknown as ExpandableRendition | null)?.displaying;
    return this.displayOperationCount > 0 || this.hasPendingUserNavigation() || Boolean(displaying);
  }

  private async runDisplayOperation<T>(operation: () => Promise<T>): Promise<T> {
    this.assertSpineSanitizerReady();
    if (this.destroyed) {
      return undefined as T;
    }
    this.displayOperationCount += 1;
    const rendition = this.rendition;
    let onDisplayError: ((error: unknown) => void) | null = null;
    const displayErrorPromise = new Promise<never>((_, reject) => {
      onDisplayError = (error: unknown) => {
        if (isAbortedViewDisplayError(error)) {
          return;
        }
        if (
          this.destroyed &&
          this.spineSanitizerError === null &&
          isAbortedSpineSanitizeError(error)
        ) {
          return;
        }
        reject(normalizeError(error, 'EPUB chapter display failed.'));
      };
    });
    displayErrorPromise.catch(() => {});
    if (rendition?.on && onDisplayError) {
      rendition.on('displayerror', onDisplayError);
      rendition.on('displayError', onDisplayError);
    }
    try {
      const result = await Promise.race([
        operation(),
        displayErrorPromise,
        this.spineSanitizerFailedPromise,
        this.destroyedPromise.then(() => undefined as T),
      ]);
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      return result;
    } catch (error) {
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      if (this.destroyed && isAbortedSpineSanitizeError(error)) {
        return undefined as T;
      }
      throw error;
    } finally {
      if (rendition?.off && onDisplayError) {
        rendition.off('displayerror', onDisplayError);
        rendition.off('displayError', onDisplayError);
      }
      this.finishDisplayOperation(true);
    }
  }

  private getLoadedContents(): Contents[] {
    const rendition = this.rendition as
      (Rendition & { getContents?: () => Contents | Contents[] | null | undefined }) | null;
    const fromRendition =
      typeof rendition?.getContents === 'function' ? rendition.getContents() : null;
    return Array.isArray(fromRendition) ? fromRendition : fromRendition ? [fromRendition] : [];
  }

  private getRenderedContents(): Contents[] {
    const list = this.getLoadedContents();
    return list.length > 0 ? list : [...this.trackedContents];
  }

  private getContentsForSection(
    canonicalTargetHref: string,
    preferredSectionIndex?: number,
  ): Contents[] {
    const all = this.getRenderedContents();
    if (all.length <= 1) return all;
    const { sections } = this.getSpine();
    const matching = all.filter((item) => {
      if (typeof item.sectionIndex !== 'number') return true;
      if (preferredSectionIndex !== undefined && item.sectionIndex === preferredSectionIndex) {
        return true;
      }
      const sectionHref = sections[item.sectionIndex]?.href;
      return sectionHref
        ? this.canonicalizeLocationHref(sectionHref) === canonicalTargetHref
        : false;
    });
    return matching.length > 0 ? matching : all;
  }

  private getActiveContents(): Contents[] {
    const combined = this.getRenderedContents();
    const startIndex = this.current?.start?.index;
    if (typeof startIndex === 'number') {
      const rawEndIndex = this.current?.end?.index;
      const endIndex = typeof rawEndIndex === 'number' ? rawEndIndex : startIndex;
      const minIndex = Math.min(startIndex, endIndex);
      const maxIndex = Math.max(startIndex, endIndex);
      const matching = combined.filter(
        (item) =>
          item.sectionIndex === undefined ||
          (item.sectionIndex >= minIndex && item.sectionIndex <= maxIndex),
      );
      if (matching.length > 0) return matching;
    }
    return combined;
  }

  private getViewportMetrics(contents: Contents): ViewportMetrics | null {
    const container = this.bindEpubContainer(contents) ?? this.viewportTarget;
    if (!container) return null;
    const viewportRect = container.getBoundingClientRect();
    const viewportWidth =
      viewportRect.width ||
      container.clientWidth ||
      this.appliedStageSize?.width ||
      this.viewportSize?.width ||
      0;
    const viewportHeight =
      viewportRect.height ||
      container.clientHeight ||
      this.appliedStageSize?.height ||
      this.viewportSize?.height ||
      0;
    if (viewportWidth <= 0) return null;

    const scrollLeft =
      (this.epubContainer ? this.epubContainer.scrollLeft : container.scrollLeft) || 0;
    const scrollTop =
      (this.epubContainer ? this.epubContainer.scrollTop : container.scrollTop) || 0;
    const frame = contents.window?.frameElement as HTMLElement | null | undefined;
    if (!frame || typeof frame.getBoundingClientRect !== 'function') {
      return {
        viewportWidth,
        viewportHeight,
        frameWidth: contents.window?.innerWidth || 0,
        frameHeight: contents.window?.innerHeight || 0,
        frameOffsetLeft: this.epubContainer ? -this.epubContainer.scrollLeft || 0 : 0,
        frameOffsetTop: this.epubContainer ? -this.epubContainer.scrollTop || 0 : 0,
        scrollLeft,
        scrollTop,
      };
    }

    const frameRect = frame.getBoundingClientRect();
    const frameWidth =
      frameRect.width ||
      frame.clientWidth ||
      frame.offsetWidth ||
      Number.parseFloat(frame.style?.width ?? '') ||
      0;
    const frameHeight =
      frameRect.height ||
      frame.clientHeight ||
      frame.offsetHeight ||
      Number.parseFloat(frame.style?.height ?? '') ||
      0;
    const rawLeft = frameRect.left - viewportRect.left;
    const rawTop = frameRect.top - viewportRect.top;
    const frameOffsetLeft =
      this.epubContainer &&
      this.epubContainer.scrollLeft !== 0 &&
      Math.abs(rawLeft - (frame.offsetLeft || 0)) < VIEWPORT_RECT_EPSILON
        ? (frame.offsetLeft || 0) - this.epubContainer.scrollLeft
        : rawLeft;
    const frameOffsetTop =
      this.epubContainer &&
      this.epubContainer.scrollTop !== 0 &&
      Math.abs(rawTop - (frame.offsetTop || 0)) < VIEWPORT_RECT_EPSILON
        ? (frame.offsetTop || 0) - this.epubContainer.scrollTop
        : rawTop;

    return {
      viewportWidth,
      viewportHeight,
      frameWidth,
      frameHeight,
      frameOffsetLeft: frameOffsetLeft || 0,
      frameOffsetTop: frameOffsetTop || 0,
      scrollLeft,
      scrollTop,
    };
  }

  private getElementRects(element: Element): DOMRect[] {
    if (typeof element.getClientRects === 'function') {
      const clientRects = element.getClientRects();
      let nonEmpty: DOMRect[] | null = null;
      for (let index = 0; index < clientRects.length; index += 1) {
        const rect = clientRects[index];
        if (rect && (rect.width > 0 || rect.height > 0)) {
          if (nonEmpty === null) nonEmpty = [rect];
          else nonEmpty.push(rect);
        }
      }
      if (nonEmpty !== null) return nonEmpty;
    }
    if (typeof element.getBoundingClientRect === 'function') {
      const bounding = element.getBoundingClientRect();
      if (bounding.width > 0 || bounding.height > 0) return [bounding];
    }
    return [];
  }

  private isRectVisibleInViewport(
    rect: DOMRectReadOnly,
    metrics: Pick<
      ViewportMetrics,
      'viewportWidth' | 'viewportHeight' | 'frameOffsetLeft' | 'frameOffsetTop'
    >,
  ): boolean {
    const left = metrics.frameOffsetLeft + rect.left;
    const right = metrics.frameOffsetLeft + rect.right;
    const horizontallyVisible =
      right > VIEWPORT_RECT_EPSILON && left < metrics.viewportWidth - VIEWPORT_RECT_EPSILON;
    if (!horizontallyVisible) return false;
    if (metrics.viewportHeight <= 0) return true;
    const top = metrics.frameOffsetTop + rect.top;
    const bottom = metrics.frameOffsetTop + rect.bottom;
    return bottom > VIEWPORT_RECT_EPSILON && top < metrics.viewportHeight - VIEWPORT_RECT_EPSILON;
  }

  private areRectsVisibleInViewport(
    rects: readonly DOMRectReadOnly[],
    metrics: Pick<
      ViewportMetrics,
      'viewportWidth' | 'viewportHeight' | 'frameOffsetLeft' | 'frameOffsetTop'
    >,
  ): boolean {
    for (let index = 0; index < rects.length; index += 1) {
      if (this.isRectVisibleInViewport(rects[index]!, metrics)) {
        return true;
      }
    }
    return false;
  }

  private isElementVisibleInViewport(
    element: Element,
    contents: Contents,
    precomputedMetrics?: Pick<
      ViewportMetrics,
      'viewportWidth' | 'viewportHeight' | 'frameOffsetLeft' | 'frameOffsetTop'
    >,
  ): boolean {
    const metrics = precomputedMetrics ?? this.getViewportMetrics(contents);
    if (!metrics) return true;
    return this.areRectsVisibleInViewport(this.getElementRects(element), metrics);
  }

  private collectVisiblePassagesInContainer(
    container: Element,
    contents: Contents,
    metrics: ViewportMetrics | null,
    pageRange: Range | null,
    seenCfis: Set<string>,
    passages: ReaderSelection[],
  ): void {
    type Frame = {
      element: Element;
      nextSibling: Element | null;
      isPassageBlock: boolean;
      hasPassageDescendant: boolean;
    };

    const stack: Frame[] = [];
    let element = container.firstElementChild;
    while (element !== null || stack.length > 0) {
      if (element !== null) {
        stack.push({
          element,
          nextSibling: element.nextElementSibling,
          isPassageBlock: isPassageBlockElement(element),
          hasPassageDescendant: false,
        });
        element = element.firstElementChild;
        continue;
      }

      const frame = stack[stack.length - 1]!;
      if (frame.isPassageBlock && !frame.hasPassageDescendant) {
        let visible = true;
        if (metrics !== null) {
          const bounds = readNonEmptyBoundingRect(frame.element);
          visible =
            (bounds === null || this.isRectVisibleInViewport(bounds, metrics)) &&
            this.isElementVisibleInViewport(frame.element, contents, metrics);
        } else if (pageRange && typeof pageRange.intersectsNode === 'function') {
          try {
            visible = pageRange.intersectsNode(frame.element);
          } catch {
            // Fall through when range belongs to another document.
          }
        }
        if (visible) this.appendPassageForBlock(frame.element, contents, seenCfis, passages);
      }

      const hasPassageBlock = frame.isPassageBlock || frame.hasPassageDescendant;
      stack.pop();
      if (hasPassageBlock && stack.length > 0) {
        stack[stack.length - 1]!.hasPassageDescendant = true;
      }
      element = frame.nextSibling;
    }
  }

  private appendPassageForBlock(
    block: Element,
    contents: Contents,
    seenCfis: Set<string>,
    passages: ReaderSelection[],
  ): void {
    const doc = contents.document;
    if (!doc) return;
    const text = normalizePassageText(block.textContent ?? '');
    if (!text) return;
    try {
      const range = doc.createRange();
      range.selectNodeContents(block);
      const cfi = contents.cfiFromRange(range);
      if (cfi && !seenCfis.has(cfi)) {
        seenCfis.add(cfi);
        passages.push({ cfi, text });
      }
    } catch {
      // Skip blocks whose CFI range cannot be computed while unloading.
    }
  }

  private resolveSingleCfiRange(cfi: string, contents?: Contents): Range | null {
    if (!cfi) return null;
    try {
      const fromContents = contents?.range?.(cfi);
      if (fromContents) return fromContents;
    } catch {
      // Try rendition range lookup next.
    }
    try {
      return this.rendition?.getRange?.(cfi) ?? null;
    } catch {
      return null;
    }
  }

  private resolveLocationRange(contents?: Contents): Range | null {
    const location = this.current ?? this.rendition?.location ?? null;
    const startCfi = location?.start?.cfi;
    if (!startCfi) return null;
    const endCfi = location?.end?.cfi ?? startCfi;
    const startRange = this.resolveSingleCfiRange(startCfi, contents);
    const endRange =
      endCfi === startCfi ? startRange : this.resolveSingleCfiRange(endCfi, contents);
    if (!startRange || !endRange) return null;
    const doc = startRange.startContainer.ownerDocument;
    if (!doc || doc !== endRange.endContainer.ownerDocument) return null;
    try {
      const range = doc.createRange();
      range.setStart(startRange.startContainer, startRange.startOffset);
      range.setEnd(endRange.endContainer, endRange.endOffset);
      return range;
    } catch {
      return null;
    }
  }

  private getFallbackPagePassages(contentsList: Contents[]): ReaderSelection[] {
    const location = this.current ?? this.rendition?.location ?? null;
    const startCfi = location?.start?.cfi ?? '';
    if (!startCfi) return [];
    const endCfi = location?.end?.cfi ?? startCfi;
    const primaryContents = contentsList[0];
    const pageRange = this.resolveLocationRange(primaryContents);
    let cfi = mergeCfiRange(startCfi, endCfi);
    let text = '';

    if (pageRange) {
      text = normalizePassageText(pageRange.toString());
      if (primaryContents?.cfiFromRange) {
        try {
          cfi = primaryContents.cfiFromRange(pageRange) || cfi;
        } catch {
          // Keep merged start..end CFI range fallback.
        }
      }
    }
    return cfi && text ? [{ cfi, text }] : [];
  }

  private isRenditionManagerReady(): boolean {
    const rendition = this.rendition as
      | (Rendition & {
          manager?: {
            stage?: unknown;
            rendered?: boolean;
            isRendered?: () => boolean;
          };
        })
      | null;
    if (!rendition || this.destroyed || !this.renditionStarted) return false;
    if (!('manager' in rendition)) return true;
    const manager = rendition.manager;
    if (!manager || typeof manager !== 'object') return false;
    if ('stage' in manager && !manager.stage) return false;
    if (typeof manager.isRendered === 'function') return manager.isRendered();
    return manager.rendered !== false;
  }

  private readCurrentRenditionLocation(): Location | null {
    const rendition = this.rendition as
      | (Rendition & {
          currentLocation?: () => unknown;
        })
      | null;
    if (
      !rendition ||
      typeof rendition.currentLocation !== 'function' ||
      !this.isRenditionManagerReady()
    ) {
      return null;
    }
    try {
      const candidate = rendition.currentLocation();
      if (!candidate || typeof candidate !== 'object' || 'then' in candidate) {
        return null;
      }
      const located = candidate as Partial<Location>;
      if (
        !located.start?.cfi ||
        typeof located.start.href !== 'string' ||
        !located.start.displayed ||
        typeof located.start.displayed.page !== 'number' ||
        typeof located.start.displayed.total !== 'number'
      ) {
        return null;
      }
      return located as Location;
    } catch {
      return null;
    }
  }

  private syncImmediateRestoreLocation(generation: number): void {
    if (this.destroyed || !this.isCurrentLocationOperation(generation)) return;
    const immediate = this.readCurrentRenditionLocation();
    if (!immediate) return;
    if (this.rendition && 'manager' in this.rendition) {
      (this.rendition as { location?: Location }).location = immediate;
    }
    if (this.current?.start.cfi !== immediate.start.cfi) {
      const wasInitialOpen = this.current === null;
      this.current = immediate;
      if (wasInitialOpen) {
        this.initialRestoreReportedCfi =
          this.pendingReports.length > 0 ? immediate.start.cfi : null;
      }
      this.syncViewportScrollAndLinks();
      this.reportLocation(immediate, 'restore');
    }
  }

  private hasDisplayedManagerView(rendition: Rendition): boolean {
    if (!('manager' in rendition)) return true;
    const expandable = rendition as unknown as ExpandableRendition;
    const manager = expandable.manager;
    if (!manager || typeof manager !== 'object') return false;
    const collection = manager.views ?? expandable.views?.() ?? null;
    if (!collection) return this.isRenditionManagerReady();
    if (typeof collection.forEach === 'function') {
      let hasDisplayed = false;
      collection.forEach((view) => {
        if (
          view &&
          view.displayed !== false &&
          (!view.iframe || view.iframe.isConnected !== false)
        ) {
          hasDisplayed = true;
        }
      });
      return hasDisplayed;
    }
    if (typeof collection.length === 'number') {
      return collection.length > 0;
    }
    return true;
  }

  private async awaitPostResizeStartupDisplay(generation: number): Promise<void> {
    const pendingRecovery = this.pendingStageRecoveryPromise;
    if (pendingRecovery) {
      await pendingRecovery;
    }
    if (this.destroyed || !this.isCurrentLocationOperation(generation)) return;
    const queue = (
      this.rendition as
        | (Rendition & {
            q?: { enqueue?: (task: () => void) => Promise<unknown> };
          })
        | null
    )?.q;
    if (typeof queue?.enqueue === 'function') {
      await queue.enqueue(() => undefined).catch(() => {});
    }
  }

  private async finishInitialOpen(generation: number): Promise<void> {
    if (this.destroyed || !this.isCurrentLocationOperation(generation)) return;
    this.syncImmediateRestoreLocation(generation);
    const resizeRevisionBeforeFlush = this.resizeRevision;
    this.flushPendingViewportResize();
    if (this.destroyed || !this.isCurrentLocationOperation(generation)) return;
    if (this.resizeRevision !== resizeRevisionBeforeFlush) {
      await this.awaitPostResizeStartupDisplay(generation);
    }
    if (this.destroyed || !this.isCurrentLocationOperation(generation)) return;
    const rendition = this.rendition;
    if (!rendition || !this.hasDisplayedManagerView(rendition)) {
      const target =
        this.current?.start.cfi ??
        rendition?.location?.start?.cfi ??
        (this.initialDisplayTarget || undefined);
      const recovered = rendition ? await this.displayAtGeneration(target, generation) : false;
      if (this.destroyed || !this.isCurrentLocationOperation(generation)) return;
      if (!recovered || !this.rendition || !this.hasDisplayedManagerView(this.rendition)) {
        throw new ReaderMessageError(
          { key: 'reader.error.epubStartupDisplayFailed' },
          'EPUB startup display did not surface a visible page.',
        );
      }
    }
    this.syncImmediateRestoreLocation(generation);
    this.restoreScrolledLookaheadOffset();
  }

  private restoreScrolledLookaheadOffset(): void {
    if (this.destroyed || !this.isScrolledFlow() || !this.rendition) return;
    const internal = this.rendition as InternalRendition;
    if (internal.settings) {
      internal.settings.offset = SCROLLED_LOOKAHEAD_OFFSET_PX;
    }
    if (internal.manager?.settings) {
      internal.manager.settings.offset = SCROLLED_LOOKAHEAD_OFFSET_PX;
    }
  }

  private shouldDeferViewportResize(ignorePendingPageTurn = false): boolean {
    return (
      !this.isRenditionManagerReady() ||
      (!ignorePendingPageTurn && this.activeTargetOperations === 0 && this.hasPendingPageTurn())
    );
  }

  private flushPendingViewportResize(ignorePendingPageTurn = false): boolean {
    if (this.shouldDeferViewportResize(ignorePendingPageTurn)) return false;
    const revisionBefore = this.resizeRevision;
    if (this.pendingLayoutSync && this.rendition) {
      this.pendingManagerResize = null;
      this.flushPendingLayoutSync(ignorePendingPageTurn);
      return this.resizeRevision !== revisionBefore;
    }
    if (this.pendingManagerResize) {
      const pending = this.pendingManagerResize;
      this.pendingManagerResize = null;
      if (pending.width && pending.height && this.rendition) {
        this.resizeStage(pending.width, pending.height);
        return this.resizeRevision !== revisionBefore;
      }
      const rect = this.viewportTarget?.getBoundingClientRect();
      const width = Math.floor(rect?.width ?? 0);
      const height = Math.floor(rect?.height ?? 0);
      if (width > 0 && height > 0 && this.rendition) {
        this.viewportSize = { width, height };
        this.syncPaginationLayout(this.appearance ?? defaultAppearance, ignorePendingPageTurn);
        return this.resizeRevision !== revisionBefore;
      }
      this.inResizeExecution = true;
      try {
        this.getManager()?.resize?.();
      } finally {
        this.inResizeExecution = false;
      }
      return true;
    }
    return false;
  }

  private observeViewport(target: HTMLElement): void {
    const measure = (rectSize: number, clientSize: number): number =>
      clientSize > 0 && Math.abs(clientSize - rectSize) < 1 ? clientSize : Math.floor(rectSize);
    const initial = target.getBoundingClientRect();
    this.viewportSize = {
      width: measure(initial.width, target.clientWidth),
      height: measure(initial.height, target.clientHeight),
    };
    if (typeof ResizeObserver === 'undefined') return;

    this.resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry || !this.rendition) return;
      const width = measure(entry.contentRect.width, target.clientWidth);
      const height = measure(entry.contentRect.height, target.clientHeight);
      if (!width || !height) return;
      if (this.viewportSize?.width === width && this.viewportSize.height === height) return;
      this.viewportSize = { width, height };
      if (!this.isRenditionManagerReady()) {
        this.pendingLayoutSync = true;
        this.applyPreDisplayStageSettings(this.appearance ?? defaultAppearance);
        return;
      }
      if (this.shouldDeferViewportResize()) {
        this.pendingLayoutSync = true;
        // If the only pending page turns are completed and the head already
        // saw its post-completion relocation, that relocation has been
        // processed (session location is current) and no later relocation
        // is guaranteed to flush this resize: apply it now instead of
        // deferring behind a settled-but-queued turn indefinitely.
        const head = this.pendingNavigations[0];
        if (
          head?.origin === 'page' &&
          head.completed &&
          head.sawPostCompleteSameCfi &&
          !this.hasUncompletedPendingPageTurn()
        ) {
          this.flushPendingViewportResize(true);
        }
        return;
      }
      this.pendingLayoutSync = false;
      this.syncPaginationLayout(this.appearance ?? defaultAppearance);
    });
    this.resizeObserver.observe(target);
  }

  syncViewportLayout(): void {
    const target = this.viewportTarget;
    if (!target || !this.rendition) return;
    const measure = (rectSize: number, clientSize: number): number =>
      clientSize > 0 && Math.abs(clientSize - rectSize) < 1 ? clientSize : Math.floor(rectSize);
    const rect = target.getBoundingClientRect();
    const width = measure(rect.width, target.clientWidth);
    const height = measure(rect.height, target.clientHeight);
    if (!width || !height) return;
    if (this.viewportSize?.width === width && this.viewportSize.height === height) {
      // A ResizeObserver callback may already have recorded this size while
      // deferring behind a page turn; flush that pending resize instead of
      // treating the explicit sync as a no-op.
      if (this.pendingLayoutSync || this.pendingManagerResize) {
        this.flushPendingViewportResize(true);
      }
      return;
    }
    this.viewportSize = { width, height };
    if (!this.isRenditionManagerReady()) {
      this.pendingLayoutSync = true;
      this.applyPreDisplayStageSettings(this.appearance ?? defaultAppearance);
      return;
    }
    this.pendingLayoutSync = false;
    this.syncPaginationLayout(this.appearance ?? defaultAppearance, true);
  }

  private applyPreDisplayStageSettings(appearance: Appearance, axisOverride?: ReaderAxis): void {
    if (!this.rendition) return;
    const axis = axisOverride ?? this.getAxis();
    const nextStageColumns: ReaderColumns =
      axis === 'vertical' || this.isScrolledFlow() ? 'single' : appearance.columns;
    if (!this.pendingLayoutSync && this.appliedStageColumns === nextStageColumns) return;
    const viewportWidth = this.viewportSize?.width ?? 0;
    const viewportHeight = this.viewportSize?.height ?? 0;
    const nextLayout = resolveReaderPaginationLayout(
      viewportWidth,
      viewportHeight,
      appearance,
      axis,
    );
    if (this.renditionStarted) {
      this.applyRenditionGapAndSpread(
        nextLayout.gap,
        nextLayout.minSpreadWidth,
        axis,
        nextLayout.spread,
      );
      this.appliedStageColumns = nextStageColumns;
    }
    if (nextLayout.stageWidth <= 0 || nextLayout.stageHeight <= 0) return;
    const rendition = this.rendition as InternalRendition;
    if (!this.isRenditionManagerReady()) {
      if (rendition.settings) {
        rendition.settings.width = nextLayout.stageWidth;
        rendition.settings.height = nextLayout.stageHeight;
      }
      if (rendition.manager?.settings) {
        rendition.manager.settings.width = nextLayout.stageWidth;
        rendition.manager.settings.height = nextLayout.stageHeight;
      }
    }
  }

  private syncPaginationLayout(
    appearance: Appearance,
    ignorePendingPageTurn = false,
    axisOverride?: ReaderAxis,
  ): void {
    const axis = axisOverride ?? this.getAxis();
    const nextStageColumns: ReaderColumns =
      axis === 'vertical' || this.isScrolledFlow() ? 'single' : appearance.columns;
    const columnsChanged = this.appliedStageColumns !== nextStageColumns;
    const viewportWidth = this.viewportSize?.width ?? 0;
    const viewportHeight = this.viewportSize?.height ?? 0;
    const nextLayout = resolveReaderPaginationLayout(
      viewportWidth,
      viewportHeight,
      appearance,
      axis,
    );
    if (this.renditionStarted) {
      this.applyRenditionGapAndSpread(
        nextLayout.gap,
        nextLayout.minSpreadWidth,
        axis,
        nextLayout.spread,
      );
      this.appliedStageColumns = nextStageColumns;
    }
    if (nextLayout.stageWidth <= 0 || nextLayout.stageHeight <= 0) {
      if (!this.renditionStarted && columnsChanged) {
        this.pendingLayoutSync = true;
      }
      return;
    }
    if (
      this.appliedStageSize?.width === nextLayout.stageWidth &&
      this.appliedStageSize.height === nextLayout.stageHeight
    ) {
      if (!this.renditionStarted && columnsChanged) {
        this.pendingLayoutSync = true;
        this.applyPreDisplayStageSettings(appearance, axis);
        return;
      }
      this.appliedStageAxis = axis;
      this.pendingLayoutSync = false;
      return;
    }
    if (!this.isRenditionManagerReady()) {
      this.pendingLayoutSync = true;
      this.applyPreDisplayStageSettings(appearance, axis);
      return;
    }
    if (this.shouldDeferViewportResize(ignorePendingPageTurn)) {
      this.pendingLayoutSync = true;
      return;
    }
    this.appliedStageAxis = axis;
    this.pendingLayoutSync = false;
    this.resizeStage(nextLayout.stageWidth, nextLayout.stageHeight);
  }

  private flushPendingLayoutSync(ignorePendingPageTurn = false): void {
    if (!this.pendingLayoutSync || !this.rendition) return;
    this.syncPaginationLayout(this.appearance ?? defaultAppearance, ignorePendingPageTurn);
  }

  private applyRenditionGapAndSpread(
    gap: number,
    minSpreadWidth: number,
    axis: ReaderAxis = this.getAxis(),
    spread: 'none' | 'auto' = axis === 'vertical' ? 'none' : 'auto',
  ): void {
    const rendition = this.rendition as InternalRendition | null;
    if (!rendition) return;
    const spreadMode = axis === 'vertical' || this.isScrolledFlow() ? 'none' : spread;
    if (rendition.settings) {
      rendition.settings.gap = gap;
      rendition.settings.minSpreadWidth = minSpreadWidth;
      rendition.settings.spread = spreadMode;
    }
    if (rendition.manager?.settings) {
      rendition.manager.settings.gap = gap;
      rendition.manager.settings.minSpreadWidth = minSpreadWidth;
      rendition.manager.settings.spread = spreadMode;
    }
    if (typeof rendition.spread === 'function') {
      rendition.spread(spreadMode, minSpreadWidth);
    }
  }

  /**
   * Target CFI of the latest navigation when its display has finished but its relocation
   * report has not been finalized yet (finalizing removes it from pendingNavigations).
   */
  private landedUnreportedNavigationTargetCfi(): string | null {
    if (this.activeTargetOperations !== 0) return null;
    const latest = this.pendingNavigations.at(-1);
    if (
      !latest ||
      latest.aborted ||
      !latest.completed ||
      !latest.targetCfi ||
      latest.generation !== this.locationGeneration
    ) {
      return null;
    }
    // Once the relocation has been processed the session (and epub.js) already sit on the
    // new page, and a plain resize is fine.
    const stillOnStartPage =
      !latest.initialStart || this.current?.start.cfi === latest.initialStart.cfi;
    return stillOnStartPage ? latest.targetCfi : null;
  }

  private resizeStage(stageWidth: number, stageHeight: number): void {
    const rendition = this.rendition;
    if (!rendition || stageWidth <= 0 || stageHeight <= 0) return;
    if (
      this.appliedStageSize?.width === stageWidth &&
      this.appliedStageSize.height === stageHeight
    ) {
      return;
    }
    if (
      this.activeTargetOperations === 0 &&
      'manager' in rendition &&
      !rendition.location?.start?.cfi
    ) {
      const fallbackLocation = this.current ?? this.readCurrentRenditionLocation();
      if (fallbackLocation) {
        (rendition as { location?: Location }).location = fallbackLocation;
      }
    }
    const hadDisplayedLocation = Boolean(rendition.location?.start?.cfi);
    // epub.js skips resize() when its cached stage size already matches, but
    // manager.updateLayout() (run by currentLocation()) refreshes that cache
    // from the live container without re-rendering the views. Drop the cache
    // so displayed views are re-laid out at the new size.
    const manager = (rendition as { manager?: { _stageSize?: unknown } }).manager;
    if (manager && hadDisplayedLocation) manager._stageSize = undefined;
    this.appliedStageSize = { width: stageWidth, height: stageHeight };
    this.layoutGeneration += 1;
    this.handlingResizedEvent = false;
    this.resizeRevision += 1;
    this.appliedLayoutState = null;
    this.invalidateTextNodeCache();
    this.displayOperationCount += 1;
    // A navigation whose display already resolved but whose relocation epub.js has not
    // reported yet (it reports a frame later) leaves rendition.location on the page the
    // reader just left. epub.js re-displays rendition.location after a plain resize, so a
    // resize in that gap (search dock closing on "Return") would snap back to the old page.
    const landedTargetCfi = this.landedUnreportedNavigationTargetCfi();
    this.inResizeExecution = true;
    try {
      // epub.js forwards the optional anchor to the manager, but its type declaration omits it.
      const anchoredRendition = rendition as Rendition & {
        resize(width: number, height: number, epubcfi: string): void;
      };
      if (
        this.reflowAnchorCfi &&
        this.activeTargetOperations === 0 &&
        !this.hasPendingNavigation()
      ) {
        anchoredRendition.resize(stageWidth, stageHeight, this.reflowAnchorCfi);
      } else if (landedTargetCfi) {
        anchoredRendition.resize(stageWidth, stageHeight, landedTargetCfi);
      } else {
        rendition.resize(stageWidth, stageHeight);
      }
    } finally {
      this.inResizeExecution = false;
      this.finishDisplayOperation();
      if (hadDisplayedLocation && this.rendition) {
        const queueItems = (
          this.rendition as unknown as {
            q?: { _q?: Array<{ promise?: Promise<unknown> }> };
          }
        ).q?._q;
        const queuedDisplay = queueItems?.at(-1)?.promise;
        if (queuedDisplay && typeof queuedDisplay.then === 'function') {
          this.trackReflowDisplayPromise(this.rendition, queuedDisplay);
        }
      }
    }
    const internalRendition = rendition as InternalRendition;
    const viewsClearedWithoutResizedEvent =
      !this.handlingResizedEvent &&
      typeof internalRendition.manager?.isRendered === 'function' &&
      internalRendition.manager.views?.length === 0 &&
      !rendition.location?.start?.cfi &&
      this.activeTargetOperations === 0 &&
      this.initialDisplayTarget !== null;
    this.handlingResizedEvent = false;
    if (viewsClearedWithoutResizedEvent) {
      const fallbackTarget = this.initialDisplayTarget;
      const recovery = this.runDisplayOperation(() =>
        fallbackTarget ? rendition.display(fallbackTarget) : rendition.display(),
      ).then(
        () => undefined,
        () => undefined,
      );
      const tracked = recovery.finally(() => {
        if (this.pendingStageRecoveryPromise === tracked) {
          this.pendingStageRecoveryPromise = null;
        }
      });
      this.pendingStageRecoveryPromise = tracked;
    }
  }

  private activeSpreadDivisor(location: Location): number {
    if (
      this.getAxis() === 'vertical' ||
      this.isScrolledFlow() ||
      this.appearance?.columns === 'single'
    ) {
      return 1;
    }
    const layoutDivisor = (
      this.rendition as (Rendition & { _layout?: { divisor?: number } }) | null
    )?._layout?.divisor;
    if (typeof layoutDivisor === 'number' && layoutDivisor > 1) {
      return layoutDivisor;
    }
    const start = location.start;
    const end = location.end;
    if (
      end &&
      end.index === start.index &&
      end.displayed?.total === start.displayed.total &&
      end.displayed.page > start.displayed.page
    ) {
      return end.displayed.page - start.displayed.page + 1;
    }
    return 1;
  }

  private cfiToXPath(cfi: string, spineIndex: number): string | null {
    try {
      if (!this.rendition) return null;
      const range = this.rendition.getRange(cfi);
      let element =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? (range.startContainer as Element)
          : range.startContainer.parentElement;
      if (!element) return null;
      const parts: string[] = [];
      while (element && element.localName !== 'body' && element.localName !== 'html') {
        const tag = element.localName;
        let index = 1;
        for (
          let sibling = element.previousElementSibling;
          sibling;
          sibling = sibling.previousElementSibling
        ) {
          if (sibling.localName === tag) index += 1;
        }
        parts.push(`${tag}[${index}]`);
        element = element.parentElement;
      }
      return toKavitaXPath(`/${parts.reverse().join('/')}`, spineIndex);
    } catch {
      return null;
    }
  }

  private async tryRestoreSavedTarget(
    cfi: string | null,
    serverXPath: string | null,
    serverPercentage: number | null,
    restoreGeneration: number,
  ): Promise<boolean> {
    if (cfi) {
      let validatedSection: SpineSection | null = null;
      let wasLoaded = false;
      let displayed = false;
      try {
        const validation = await this.validateSavedCfi(cfi, restoreGeneration);
        if (validation.valid) {
          validatedSection = validation.section;
          wasLoaded = validation.wasLoaded;
          displayed = await this.displayAtGeneration(cfi, restoreGeneration);
          if (displayed) {
            return true;
          }
        }
      } catch (error) {
        if (this.spineSanitizerError) throw this.spineSanitizerError;
        void error;
        // A saved CFI can name a section removed in a newer copy of the EPUB.
      } finally {
        if (!displayed && validatedSection) {
          this.unloadTemporarySection(validatedSection, wasLoaded);
        }
      }
    }
    if (serverXPath && (await this.displayXPath(serverXPath, restoreGeneration))) {
      return true;
    }
    if (
      serverPercentage &&
      serverPercentage > 0 &&
      (await this.displayPercentage(serverPercentage, restoreGeneration))
    ) {
      return true;
    }
    return false;
  }

  private async restoreInitialLocation(
    cfi: string | null,
    serverXPath: string | null,
    serverPercentage: number | null,
    restoreGeneration: number,
  ): Promise<{ displayed: boolean; restoredSaved: boolean }> {
    this.initialRestoreFallbackUsed = false;
    this.initialRestoreFallbackRestored = false;
    if (await this.tryRestoreSavedTarget(cfi, serverXPath, serverPercentage, restoreGeneration)) {
      return { displayed: true, restoredSaved: true };
    }
    const fallback = this.initialRestoreFallback;
    if (fallback && this.isCurrentLocationOperation(restoreGeneration)) {
      this.initialRestoreFallbackUsed = true;
      if (
        await this.tryRestoreSavedTarget(
          fallback.cfi,
          fallback.xpath,
          fallback.percentage,
          restoreGeneration,
        )
      ) {
        this.initialRestoreFallbackRestored = true;
        return { displayed: true, restoredSaved: false };
      }
    }
    return {
      displayed: await this.displayAtGeneration(undefined, restoreGeneration),
      restoredSaved: false,
    };
  }

  private async validateSavedCfi(
    cfi: string,
    generation: number,
  ): Promise<{ valid: boolean; section: SpineSection | null; wasLoaded: boolean }> {
    const cfiIndex = parseCfiSpineIndex(cfi);
    if (cfiIndex === null) return { valid: false, section: null, wasLoaded: false };
    const section = this.getSpine().sections[cfiIndex];
    if (!section) return { valid: false, section: null, wasLoaded: false };

    const CfiClass = (ePub as unknown as { CFI?: EpubCfiRuntimeConstructor }).CFI;
    if (typeof CfiClass !== 'function') {
      return { valid: true, section: null, wasLoaded: false };
    }

    if (!this.isCurrentLocationOperation(generation)) {
      return { valid: false, section: null, wasLoaded: false };
    }

    let parsed: EpubCfiRuntime;
    try {
      parsed = new CfiClass(cfi);
      const offset = parsed.path?.terminal?.offset ?? null;
      if (
        !parsed.isCfiString(cfi) ||
        parsed.range ||
        parsed.spinePos !== section.index ||
        !Array.isArray(parsed.path?.steps) ||
        parsed.path.steps.some(
          (step, index) =>
            !step ||
            !Number.isInteger(step.index) ||
            step.index < 0 ||
            (step.type !== 'element' && index !== parsed.path.steps.length - 1),
        ) ||
        (offset !== null && (!Number.isInteger(offset) || offset < 0))
      ) {
        return { valid: false, section: null, wasLoaded: false };
      }
    } catch {
      return { valid: false, section: null, wasLoaded: false };
    }

    const wasLoaded = Boolean(section.contents && section.document);
    let valid = false;
    try {
      if (!wasLoaded) {
        const request = this.book.load.bind(this.book) as (url: string) => Promise<Document>;
        await section.load(request);
      }
      if (!this.isCurrentLocationOperation(generation) || !section.document) {
        return { valid: false, section, wasLoaded };
      }
      const root = section.document.documentElement;
      if (!root) return { valid: false, section, wasLoaded };
      let current: Node | null = root;
      for (let index = 0; index < parsed.path.steps.length; index += 1) {
        const step = parsed.path.steps[index];
        if (!step || !Number.isInteger(step.index) || step.index < 0 || !current) {
          return { valid: false, section, wasLoaded };
        }
        if (step.type === 'element') {
          if (current.nodeType !== Node.ELEMENT_NODE) {
            return { valid: false, section, wasLoaded };
          }
          const parent = current as Element;
          if (step.id) {
            const indexed = parent.children[step.index];
            const byId =
              indexed?.getAttribute('id') === step.id
                ? indexed
                : root.ownerDocument.getElementById(step.id);
            if (!byId || !root.contains(byId)) return { valid: false, section, wasLoaded };
            current = byId;
          } else {
            current = parent.children[step.index] ?? null;
          }
        } else {
          if (index !== parsed.path.steps.length - 1 || current.nodeType !== Node.ELEMENT_NODE) {
            return { valid: false, section, wasLoaded };
          }
          const textNodes: Text[] = [];
          for (const child of current.childNodes) {
            if (child.nodeType === Node.TEXT_NODE) textNodes.push(child as Text);
          }
          current = textNodes[step.index] ?? null;
        }
      }
      if (!current) return { valid: false, section, wasLoaded };
      const offset = parsed.path.terminal?.offset ?? null;
      if (offset === null) {
        valid = true;
      } else if (Number.isInteger(offset) && offset >= 0) {
        valid =
          current.nodeType === Node.TEXT_NODE
            ? offset <= (current as Text).data.length
            : current.nodeType === Node.ELEMENT_NODE && offset <= current.childNodes.length;
      }
      return { valid, section, wasLoaded };
    } catch (error) {
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      void error;
      return { valid: false, section, wasLoaded };
    } finally {
      if (!valid) {
        this.unloadTemporarySection(section, wasLoaded);
      }
    }
  }

  private snapshotTargetLocation(): Location | null {
    const location =
      this.current ?? this.readCurrentRenditionLocation() ?? this.rendition?.location ?? null;
    if (!location?.start?.cfi) return null;
    return {
      ...location,
      start: {
        ...location.start,
        ...(location.start.displayed ? { displayed: { ...location.start.displayed } } : {}),
      },
      ...(location.end
        ? {
            end: {
              ...location.end,
              ...(location.end.displayed ? { displayed: { ...location.end.displayed } } : {}),
            },
          }
        : {}),
    } as Location;
  }

  private async restoreSnapshotAfterResize(
    priorLocation: Location | null,
    generation: number,
  ): Promise<void> {
    const rendition = this.rendition;
    if (
      !rendition ||
      this.destroyed ||
      this.spineSanitizerError ||
      !this.isCurrentLocationOperation(generation) ||
      !priorLocation?.start?.cfi
    ) {
      return;
    }
    this.cancelNavigationOperation(generation, false);
    this.current = priorLocation;
    if ('manager' in rendition || 'location' in rendition) {
      setWritableRenditionLocation(rendition, priorLocation);
    }
    try {
      await this.displayAtGeneration(priorLocation.start.cfi, generation);
    } catch {
      if (this.spineSanitizerError) throw this.spineSanitizerError;
    }
  }

  private async runTargetOperation<T>(
    generation: number,
    priorLocation: Location | null,
    restoreOnFalse: boolean,
    operation: () => Promise<T>,
  ): Promise<T> {
    const resizeRevisionAtStart = this.resizeRevision;
    this.activeTargetOperations += 1;
    try {
      const result = await operation();
      if (
        restoreOnFalse &&
        result === false &&
        this.resizeRevision !== resizeRevisionAtStart &&
        this.isCurrentLocationOperation(generation)
      ) {
        await this.restoreSnapshotAfterResize(priorLocation, generation);
      }
      return result;
    } catch (error) {
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      if (
        this.resizeRevision !== resizeRevisionAtStart &&
        this.isCurrentLocationOperation(generation)
      ) {
        await this.restoreSnapshotAfterResize(priorLocation, generation);
      }
      throw error;
    } finally {
      this.activeTargetOperations = Math.max(0, this.activeTargetOperations - 1);
      if (this.activeTargetOperations === 0) this.flushPreReflowCaptures();
      this.flushPendingViewportResize();
    }
  }

  private areManagerViewsCleared(rendition: Rendition): boolean {
    if (!('manager' in rendition)) return false;
    const expandable = rendition as unknown as ExpandableRendition;
    const manager = expandable.manager;
    if (!manager || typeof manager !== 'object') return false;
    if (manager.views && typeof manager.views.length === 'number') {
      return manager.views.length === 0;
    }
    const collection = manager.views ?? expandable.views?.() ?? null;
    if (!collection) return false;
    if (typeof collection.forEach === 'function') {
      let count = 0;
      collection.forEach(() => {
        count += 1;
      });
      return count === 0;
    }
    if (typeof collection.length === 'number') {
      return collection.length === 0;
    }
    return false;
  }

  private applyPendingPreviousColumnScroll(section?: { href?: string; index?: number }): void {
    const pending = this.pendingPreviousRetry;
    if (!pending) return;
    if (!this.isCurrentLocationOperation(pending.generation)) {
      this.pendingPreviousRetry = null;
      return;
    }
    const matchesSection =
      pending.index !== undefined && section?.index !== undefined
        ? pending.index === section.index
        : !section?.href || pending.href === section.href;
    if (!matchesSection) return;
    this.pendingPreviousRetry = null;

    const rendition = this.rendition;
    if (!rendition) return;
    const expandable = rendition as unknown as ExpandableRendition;
    const manager = expandable.manager;
    if (manager?.isPaginated === false) return;
    if (manager?.settings?.axis === 'vertical') {
      this.expandActiveViews(rendition);
      const container = manager?.container ?? this.bindEpubContainer();
      if (manager?.layout) {
        this.syncVerticalLayoutMetrics(
          manager.layout as unknown as EpubLayoutInternal,
          manager as unknown as EpubManagerInternal,
        );
      }
      const stride =
        manager?.layout?.delta ||
        container?.clientHeight ||
        container?.offsetHeight ||
        this.viewportSize?.height ||
        0;
      const scrollHeight = container?.scrollHeight ?? 0;
      if (!(stride > 0) || !(scrollHeight > 0)) return;
      const targetTop = Math.max(0, scrollHeight - stride);
      if (typeof manager?.scrollTo === 'function') {
        manager.scrollTo(0, targetTop, true);
      } else if (container) {
        container.scrollLeft = 0;
        container.scrollTop = targetTop;
      }
      this.syncScrollLock();
      this.syncVisibleColumnLinks();
      return;
    }
    if (manager?.settings?.axis && manager.settings.axis !== 'horizontal') return;
    this.expandActiveViews(rendition);

    const container = manager?.container ?? this.bindEpubContainer();
    let maxViewWidth = 0;
    const collection = manager?.views ?? expandable.views?.() ?? null;
    collection?.forEach?.((view) => {
      if (!view || view.displayed === false) return;
      if (
        section?.index !== undefined &&
        view.section?.index !== undefined &&
        view.section.index !== section.index
      ) {
        return;
      }
      const rawWidth = view.width?.();
      if (typeof rawWidth === 'number' && Number.isFinite(rawWidth) && rawWidth > maxViewWidth) {
        maxViewWidth = rawWidth;
      }
    });

    const scrollWidth = Math.max(container?.scrollWidth ?? 0, maxViewWidth);
    const delta =
      manager?.layout?.delta ||
      container?.clientWidth ||
      container?.offsetWidth ||
      this.appliedStageSize?.width ||
      this.viewportSize?.width ||
      0;
    if (!(delta > 0) || !(scrollWidth > 0)) return;

    const direction = manager?.settings?.direction ?? this.readingDirection();
    const targetLeft =
      direction === 'rtl'
        ? manager?.settings?.rtlScrollType === 'default'
          ? 0
          : scrollWidth * -1 + delta
        : Math.max(0, scrollWidth - delta);

    if (typeof manager?.scrollTo === 'function') {
      manager.scrollTo(targetLeft, 0, true);
    } else if (container) {
      container.scrollLeft = targetLeft;
    }
    const bound = this.bindEpubContainer();
    if (bound) this.lockedScrollLeft = bound.scrollLeft;
    this.syncVisibleColumnLinks();
  }

  private async displayAtGeneration(
    target: string | undefined,
    generation: number,
  ): Promise<boolean> {
    for (
      let attempt = 0;
      attempt < MAX_RESIZE_DISPLAY_ATTEMPTS && this.isCurrentLocationOperation(generation);
      attempt += 1
    ) {
      const rendition = this.rendition;
      if (!rendition) return false;
      if (!this.current?.start?.cfi && !rendition.location?.start?.cfi) {
        this.initialDisplayTarget = target ?? '';
      }
      const resizeRevisionBefore = this.resizeRevision;
      this.activeTargetOperations += 1;
      this.suppressUserReportBindingCount += 1;
      try {
        const isSyncNav = this.activeNavigationGeneration === generation;
        if (isSyncNav) this.synchronousNavigationDepth += 1;
        let displayPromise: Promise<void>;
        try {
          displayPromise = this.runDisplayOperation(async () => {
            const prevEnqueuing = this.enqueuingAwaitedDisplay;
            this.enqueuingAwaitedDisplay = true;
            let displayed: Promise<unknown>;
            try {
              displayed = target === undefined ? rendition.display() : rendition.display(target);
            } finally {
              this.enqueuingAwaitedDisplay = prevEnqueuing;
            }
            await displayed;
          });
        } finally {
          if (isSyncNav) {
            this.synchronousNavigationDepth = Math.max(0, this.synchronousNavigationDepth - 1);
          }
        }
        await displayPromise;
        if (!this.isCurrentLocationOperation(generation)) return false;
        if (this.resizeRevision !== resizeRevisionBefore) {
          continue;
        }
        if (!this.hasDisplayedManagerView(rendition)) {
          return false;
        }
        return true;
      } catch (error) {
        if (this.spineSanitizerError) throw this.spineSanitizerError;
        if (!this.isCurrentLocationOperation(generation)) return false;
        if (isAbortedViewDisplayError(error)) {
          if (this.resizeRevision !== resizeRevisionBefore) {
            continue;
          }
          return false;
        }
        throw error;
      } finally {
        this.suppressUserReportBindingCount = Math.max(0, this.suppressUserReportBindingCount - 1);
        this.activeTargetOperations = Math.max(0, this.activeTargetOperations - 1);
        if (this.activeTargetOperations === 0) this.flushPreReflowCaptures();
      }
    }
    return false;
  }

  private async displayXPath(xpath: string, generation: number): Promise<boolean> {
    if (!this.rendition || !this.isCurrentLocationOperation(generation)) return false;
    const target = parseKavitaXPath(xpath);
    if (!target) return false;
    const section = this.getSpine().sections[target.spineIndex];
    if (!section) return false;

    this.activeTargetOperations += 1;
    try {
      for (
        let attempt = 0;
        attempt < MAX_RESIZE_DISPLAY_ATTEMPTS && this.isCurrentLocationOperation(generation);
        attempt += 1
      ) {
        const rendition = this.rendition;
        if (!rendition) return false;
        const revisionAtAttemptStart = this.resizeRevision;
        try {
          if (target.contentXPath !== '/html/body') {
            let targetDocument = this.getLoadedContents().find(
              (item) => item.sectionIndex === target.spineIndex,
            )?.document;
            if (!targetDocument) {
              const wasLoaded = Boolean(section.contents);
              try {
                const request = this.book.load.bind(this.book) as (
                  url: string,
                ) => Promise<Document>;
                await section.load(request);
                targetDocument = section.document ?? undefined;
              } finally {
                if (!wasLoaded) section.unload();
              }
            }
            if (
              !this.isCurrentLocationOperation(generation) ||
              !targetDocument ||
              !resolveContentXPath(targetDocument, target.contentXPath)
            ) {
              return false;
            }
          }
          if (!(await this.displayAtGeneration(section.href, generation))) {
            return false;
          }
          if (!this.isCurrentLocationOperation(generation)) return false;
          const liveSection = this.readCurrentRenditionLocation();
          if (!liveSection?.start?.cfi || liveSection.start.index !== target.spineIndex) {
            return false;
          }
          if (target.contentXPath === '/html/body') return true;
          const revisionAfterSection = this.resizeRevision;
          const contents = this.getLoadedContents().find(
            (item) => item.sectionIndex === target.spineIndex,
          );
          if (!contents) {
            if (this.resizeRevision !== revisionAfterSection) {
              continue;
            }
            return false;
          }
          const node = resolveContentXPath(contents.document, target.contentXPath);
          if (!node) return false;
          const cfi = this.cfiFromXPathNode(contents, node);
          if (!(contents.range(cfi) as Range | null)) return false;
          const displayedTarget = await this.displayAtGeneration(cfi, generation);
          if (displayedTarget) {
            const live = this.readCurrentRenditionLocation();
            if (!live?.start?.cfi || live.start.index !== target.spineIndex) return false;
            if (live.start.cfi === cfi) return true;
            if (!live.end?.cfi) return false;
            const fromStart = compareSearchCfis(live.start.cfi, cfi);
            const toEnd = compareSearchCfis(cfi, live.end.cfi);
            return fromStart !== null && fromStart <= 0 && toEnd !== null && toEnd <= 0;
          }
          if (
            this.isCurrentLocationOperation(generation) &&
            this.resizeRevision !== revisionAfterSection
          ) {
            continue;
          }
          return false;
        } catch {
          if (this.spineSanitizerError) throw this.spineSanitizerError;
          if (
            this.isCurrentLocationOperation(generation) &&
            this.resizeRevision !== revisionAtAttemptStart
          ) {
            continue;
          }
          // A server XPath from a changed EPUB is not safe to guess around.
          return false;
        }
      }
      return false;
    } finally {
      this.activeTargetOperations = Math.max(0, this.activeTargetOperations - 1);
      if (this.activeTargetOperations === 0) this.flushPreReflowCaptures();
    }
  }

  private cfiFromXPathNode(contents: Contents, node: Element): string {
    const walker = contents.document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
      if (current.parentElement?.localName === 'style') continue;
      const offset = current.textContent?.search(/\S/) ?? -1;
      if (offset >= 0) {
        const range = contents.document.createRange();
        range.setStart(current, offset);
        range.collapse(true);
        return contents.cfiFromRange(range);
      }
    }
    return contents.cfiFromNode(node);
  }

  private async displayPercentage(
    percentage: number,
    generation: number,
    jumpTarget?: ReaderLinkReturnTarget | null,
  ): Promise<boolean> {
    if (!Number.isFinite(percentage) || !this.isCurrentLocationOperation(generation)) return false;
    const { linearSections } = this.getSpine();
    const target = resolveSpinePercentageTarget(percentage, linearSections.length);
    if (!target) return false;
    const section = linearSections[target.sectionIndex];
    if (!section) return false;

    if (jumpTarget !== undefined) {
      const initialViewport = this.viewportSize;
      const initialResizeRevision = this.resizeRevision;
      this.activeJump = {
        generation,
        resizeRevision: initialResizeRevision,
        targetHref: section.href,
        returnTarget: jumpTarget,
        suppressIntermediate: true,
      };
      try {
        let rendered = await this.readRenderedLocation();
        if (
          !this.isCurrentLocationOperation(generation) ||
          this.viewportSize !== initialViewport ||
          this.resizeRevision !== initialResizeRevision
        ) {
          return false;
        }
        if (!rendered || !this.matchesSpineHref(rendered.start.href, section.href)) {
          await this.runDisplayOperation(async () => {
            await this.rendition?.display(section.href);
          });
          if (
            !this.isCurrentLocationOperation(generation) ||
            this.viewportSize !== initialViewport ||
            this.resizeRevision !== initialResizeRevision
          ) {
            return false;
          }
          rendered = await this.readRenderedLocation();
          if (
            !this.isCurrentLocationOperation(generation) ||
            this.viewportSize !== initialViewport ||
            this.resizeRevision !== initialResizeRevision
          ) {
            return false;
          }
          if (rendered && !this.matchesSpineHref(rendered.start.href, section.href)) {
            return false;
          }
        }
        const renderedPosition = rendered?.start
          ? this.locationPagePosition(rendered)
          : { pageIndex: 0, pageCount: 1 };
        const totalPages = renderedPosition.pageCount;
        const currentPageIndex = renderedPosition.pageIndex;
        const targetPageIndex = resolveSectionPageIndex(target.sectionProgress, totalPages);
        if (targetPageIndex !== currentPageIndex) {
          if (
            !(await this.moveToSectionPage(
              targetPageIndex,
              totalPages,
              generation,
              section.href,
              jumpTarget,
            ))
          ) {
            return false;
          }
        } else if (rendered && this.matchesSpineHref(rendered.start.href, section.href)) {
          this.settledJumpLocation = {
            generation,
            resizeRevision: initialResizeRevision,
            cfi: rendered.start.cfi,
          };
          this.current = rendered;
          if (this.rendition && 'manager' in this.rendition) {
            (this.rendition as { location?: Location }).location = rendered;
          }
          if (jumpTarget?.cfi !== rendered.start.cfi) {
            this.illustrationGeneration += 1;
            this.cancelPendingSelections();
            this.onSelection?.(null);
            this.reportLocation(rendered, 'jump', jumpTarget);
          }
        } else {
          this.pendingJumpOperation = {
            generation,
            resizeRevision: initialResizeRevision,
            origin: 'jump',
            returnTarget: jumpTarget,
            expectedHref: section.href,
            expectedPageIndex: targetPageIndex,
            expectedCfi: null,
          };
        }
        return (
          this.isCurrentLocationOperation(generation) &&
          this.viewportSize === initialViewport &&
          this.resizeRevision === initialResizeRevision
        );
      } catch {
        this.clearPendingJump(generation);
        if (this.spineSanitizerError) throw this.spineSanitizerError;
        return false;
      } finally {
        this.clearActiveJump(generation);
      }
    }

    this.activeTargetOperations += 1;
    try {
      for (
        let attempt = 0;
        attempt < MAX_RESIZE_DISPLAY_ATTEMPTS && this.isCurrentLocationOperation(generation);
        attempt += 1
      ) {
        const revisionAtAttemptStart = this.resizeRevision;
        this.activeJump = {
          generation,
          resizeRevision: revisionAtAttemptStart,
          targetHref: section.href,
          returnTarget: null,
          suppressIntermediate: false,
        };
        try {
          let rendered = await this.readRenderedLocation();
          if (!this.isCurrentLocationOperation(generation)) return false;
          if (this.resizeRevision !== revisionAtAttemptStart) continue;
          if (!rendered || !this.matchesSpineHref(rendered.start.href, section.href)) {
            if (!(await this.displayAtGeneration(section.href, generation))) return false;
            if (!this.isCurrentLocationOperation(generation)) return false;
            if (this.resizeRevision !== revisionAtAttemptStart) continue;
            rendered = await this.readRenderedLocation();
            if (!this.isCurrentLocationOperation(generation)) return false;
            if (this.resizeRevision !== revisionAtAttemptStart) continue;
            if (rendered && !this.matchesSpineHref(rendered.start.href, section.href)) {
              return false;
            }
          }
          const renderedPosition = rendered?.start
            ? this.locationPagePosition(rendered)
            : { pageIndex: 0, pageCount: 1 };
          const totalPages = renderedPosition.pageCount;
          const currentPageIndex = renderedPosition.pageIndex;
          const targetPageIndex = resolveSectionPageIndex(target.sectionProgress, totalPages);
          if (targetPageIndex !== currentPageIndex) {
            const manager = (
              this.rendition as unknown as {
                manager?: {
                  layout?: { delta?: number };
                  moveTo?: (offset: { left: number; top: number }, width?: number) => void;
                };
              }
            )?.manager;
            const canMoveIntraSection =
              this.isScrolledFlow() ||
              ((manager?.layout?.delta ?? 0) > 0 && typeof manager?.moveTo === 'function');
            if (
              canMoveIntraSection &&
              !(await this.moveToSectionPage(targetPageIndex, totalPages, generation, section.href))
            ) {
              if (this.resizeRevision !== revisionAtAttemptStart) continue;
              return false;
            }
          }
          if (this.resizeRevision !== revisionAtAttemptStart) continue;
          return this.isCurrentLocationOperation(generation);
        } catch {
          this.clearPendingJump(generation);
          if (this.spineSanitizerError) throw this.spineSanitizerError;
          if (
            this.isCurrentLocationOperation(generation) &&
            this.resizeRevision !== revisionAtAttemptStart
          ) {
            continue;
          }
          return false;
        } finally {
          this.clearActiveJump(generation);
        }
      }
      return false;
    } finally {
      this.activeTargetOperations = Math.max(0, this.activeTargetOperations - 1);
    }
  }

  private matchesSpineHref(actualHref: string, expectedHref: string): boolean {
    if (actualHref === expectedHref) return true;
    const { hrefs } = this.getSpine();
    return (
      (matchSpineHref(actualHref, hrefs) ?? actualHref) ===
      (matchSpineHref(expectedHref, hrefs) ?? expectedHref)
    );
  }

  private matchesPendingJump(
    location: Location,
    pending: NonNullable<ReaderSession['pendingJumpOperation']>,
  ): boolean {
    if (pending.expectedCfi !== null) {
      return location.start.cfi === pending.expectedCfi;
    }
    if (pending.expectedHref && !this.matchesSpineHref(location.start.href, pending.expectedHref)) {
      return false;
    }
    const { pageIndex } = this.locationPagePosition(location);
    return pageIndex === pending.expectedPageIndex;
  }

  private async readRenderedLocation(): Promise<Location | null> {
    const rendition = this.rendition as
      | (Omit<Rendition, 'currentLocation'> & {
          currentLocation?: () => Location | Promise<Location> | undefined;
        })
      | null;
    if (!rendition) return null;
    try {
      const located = await Promise.resolve(rendition.currentLocation?.());
      if (located?.start) return located;
    } catch {
      // Fall back to the rendition's cached location if currentLocation fails.
    }
    if (rendition.location?.start) return rendition.location;
    return this.current?.start ? this.current : null;
  }

  private resolveScrolledPageHeight(
    container: HTMLElement,
    manager?: { layout?: { height?: number } } | null,
  ): number {
    if (container.clientHeight > 0) return container.clientHeight;
    const rectHeight = container.getBoundingClientRect?.().height ?? 0;
    if (rectHeight > 0) return rectHeight;
    if (manager?.layout?.height && manager.layout.height > 0) return manager.layout.height;
    return this.viewportSize?.height ?? 0;
  }

  private resolveScrolledSectionGeometry(
    container: HTMLElement,
    expectedHref: string | null = null,
    expectedIndex: number | null = null,
  ): { viewTop: number; sectionHeight: number } {
    type ScrolledView = {
      displayed?: boolean;
      element?: HTMLElement;
      section?: { href?: string; index?: number };
      height?: () => number;
    };
    const manager = (
      this.rendition as unknown as {
        manager?: {
          views?: {
            forEach?: (callback: (view: ScrolledView) => void) => void;
            first?: () => ScrolledView | undefined;
          };
        };
      } | null
    )?.manager;
    let matchedView: ScrolledView | null = null;
    manager?.views?.forEach?.((view) => {
      if (!view || view.displayed === false) return;
      if (expectedIndex !== null && view.section?.index === expectedIndex) {
        matchedView = view;
        return;
      }
      if (
        !matchedView &&
        expectedHref &&
        typeof view.section?.href === 'string' &&
        this.matchesSpineHref(view.section.href, expectedHref)
      ) {
        matchedView = view;
      }
    });
    const targetView: ScrolledView | undefined = matchedView ?? manager?.views?.first?.();
    const element = targetView?.element;
    let viewTop = 0;
    if (element) {
      const containerRect = container.getBoundingClientRect?.();
      const viewRect = element.getBoundingClientRect?.();
      const hasLayoutRects = Boolean(
        containerRect &&
        viewRect &&
        (containerRect.height > 0 ||
          viewRect.height > 0 ||
          viewRect.top !== 0 ||
          containerRect.top !== 0),
      );
      viewTop = hasLayoutRects
        ? Math.max(0, Math.round(viewRect!.top - containerRect!.top + container.scrollTop))
        : Math.max(0, element.offsetTop ?? 0);
    }
    let sectionHeight = 0;
    if (targetView) {
      const candidates = [
        typeof targetView.height === 'function' ? targetView.height() : 0,
        element?.getBoundingClientRect?.().height ?? 0,
        element?.offsetHeight ?? 0,
        element?.scrollHeight ?? 0,
      ];
      for (const candidate of candidates) {
        if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
          sectionHeight = candidate;
          break;
        }
      }
    }
    if (sectionHeight <= 0 && container.scrollHeight > 0) {
      sectionHeight = container.scrollHeight;
    }
    return { viewTop, sectionHeight };
  }

  private resolveScrolledSectionViewTop(
    container: HTMLElement,
    expectedHref: string | null = null,
    expectedIndex: number | null = null,
  ): number {
    return this.resolveScrolledSectionGeometry(container, expectedHref, expectedIndex).viewTop;
  }

  private async moveToSectionPage(
    targetPageIndex: number,
    totalPages: number,
    generation: number,
    expectedHref: string | null,
    jumpTarget?: ReaderLinkReturnTarget | null,
  ): Promise<boolean> {
    const rendition = this.rendition;
    if (!rendition || !this.isCurrentLocationOperation(generation)) return false;
    const manager = (
      rendition as unknown as {
        manager?: {
          isPaginated?: boolean;
          container?: HTMLElement;
          scrollTop?: number;
          settings?: { axis?: string; direction?: string };
          layout?: { delta?: number; height?: number };
          views?: {
            first?: () => { width?: () => number; height?: () => number } | undefined;
          };
          moveTo?: (offset: { left: number; top: number }, width?: number) => void;
        };
      }
    ).manager;
    const isScrolled = this.isScrolledFlow();
    const isVertical =
      Boolean(manager?.isPaginated && manager.settings?.axis === 'vertical') ||
      this.getAxis() === 'vertical';
    const scrolledContainer = isScrolled ? (manager?.container ?? this.bindEpubContainer()) : null;
    const scrolledPageHeight = scrolledContainer
      ? this.resolveScrolledPageHeight(scrolledContainer, manager)
      : 0;
    const delta =
      (isVertical ? manager?.layout?.delta || manager?.layout?.height : manager?.layout?.delta) ??
      0;
    const moveTo = manager?.moveTo;
    if (isScrolled) {
      if (!scrolledContainer || !(scrolledPageHeight > 0)) return false;
    } else if (delta <= 0 || typeof moveTo !== 'function') {
      return false;
    }
    const resizeRevision = this.resizeRevision;
    const queue = (
      rendition as Rendition & {
        q?: { enqueue?: (task: () => void) => Promise<unknown> };
      }
    ).q;
    await this.runDisplayOperation(async () => {
      const applyMove = () => {
        if (
          !this.isCurrentLocationOperation(generation) ||
          this.resizeRevision !== resizeRevision
        ) {
          return;
        }
        if (isScrolled && scrolledContainer) {
          const activeHref =
            expectedHref ??
            this.current?.start.href ??
            this.rendition?.location?.start.href ??
            null;
          const viewTop = this.resolveScrolledSectionViewTop(scrolledContainer, activeHref);
          const desiredTop = Math.max(
            0,
            Math.round(viewTop + targetPageIndex * scrolledPageHeight),
          );
          const maxTop =
            scrolledContainer.scrollHeight > scrolledPageHeight
              ? scrolledContainer.scrollHeight - scrolledPageHeight
              : null;
          const targetTop = maxTop !== null ? Math.min(maxTop, desiredTop) : desiredTop;
          scrolledContainer.scrollTop = targetTop;
          if (manager) {
            manager.scrollTop = targetTop;
          }
          this.lockedScrollTop = targetTop;
        } else {
          const firstView = manager?.views?.first?.();
          if (isVertical) {
            const viewHeight = firstView?.height?.() ?? totalPages * delta;
            moveTo!.call(manager, { left: 0, top: targetPageIndex * delta }, viewHeight);
          } else {
            const viewWidth = firstView?.width?.() ?? totalPages * delta;
            const isHorizontalRtl = manager?.settings?.direction === 'rtl';
            const left = isHorizontalRtl
              ? Math.max(0, viewWidth - (targetPageIndex + 1) * delta)
              : targetPageIndex * delta;
            moveTo!.call(manager, { left, top: 0 }, viewWidth);
          }
        }
        const postMove = this.readCurrentRenditionLocation();
        const postMoveMatches =
          postMove !== null &&
          this.locationPagePosition(postMove).pageIndex === targetPageIndex &&
          (!expectedHref || this.matchesSpineHref(postMove.start.href, expectedHref));
        this.pendingJumpOperation = {
          generation,
          resizeRevision,
          origin: jumpTarget !== undefined ? 'jump' : 'restore',
          returnTarget: jumpTarget ?? null,
          expectedHref,
          expectedPageIndex: targetPageIndex,
          expectedCfi: postMoveMatches ? postMove.start.cfi : null,
        };
      };
      if (typeof queue?.enqueue === 'function') {
        await queue.enqueue(applyMove);
      } else {
        applyMove();
      }
      if (!this.isCurrentLocationOperation(generation) || this.resizeRevision !== resizeRevision) {
        this.clearPendingJump(generation);
        return;
      }
      await rendition.reportLocation?.();
      if (!this.isCurrentLocationOperation(generation) || this.resizeRevision !== resizeRevision) {
        this.clearPendingJump(generation);
        return;
      }
      const pending = this.pendingJumpOperation;
      if (pending && pending.generation === generation) {
        const immediateLocation = this.readCurrentRenditionLocation();
        if (immediateLocation && this.matchesPendingJump(immediateLocation, pending)) {
          this.relocated?.(immediateLocation);
        }
      }
    });
    return this.isCurrentLocationOperation(generation) && this.resizeRevision === resizeRevision;
  }

  private clearActiveJump(generation: number): void {
    if (this.activeJump?.generation === generation) {
      this.activeJump = null;
    }
  }

  private clearPendingJump(generation: number): void {
    if (this.pendingJumpOperation?.generation === generation) {
      this.pendingJumpOperation = null;
    }
  }

  private enqueueNavigationDispatchMarker(operation: PendingNavigationOperation): void {
    const queue = (
      this.rendition as
        | (Rendition & {
            q?: { enqueue?: (task: () => void) => Promise<unknown> };
          })
        | null
    )?.q;
    if (typeof queue?.enqueue === 'function') {
      void queue
        .enqueue(() => {
          if (operation.aborted || !this.pendingNavigations.includes(operation)) return;
          const latestStart =
            this.readCurrentRenditionLocation()?.start ??
            this.current?.start ??
            this.rendition?.location?.start;
          if (latestStart && this.pendingNavigations[0] === operation) {
            operation.initialStart = { cfi: latestStart.cfi, href: latestStart.href };
          }
          operation.dispatched = true;
        })
        .catch(() => {});
      return;
    }
    operation.dispatched = true;
  }

  private isOperationActive(operation: PendingNavigationOperation): boolean {
    return (
      !this.destroyed &&
      this.rendition !== null &&
      !operation.aborted &&
      operation.generation > this.lastRestoreGeneration
    );
  }

  private runTrackedDisplayOperation<T>(generation: number, display: () => Promise<T>): Promise<T> {
    const isSyncNav = this.activeNavigationGeneration === generation;
    if (isSyncNav) this.synchronousNavigationDepth += 1;
    let operationPromise: Promise<T>;
    try {
      operationPromise = this.runDisplayOperation(() => {
        const expandable = this.rendition as unknown as ExpandableRendition | null;
        const previousDisplaying = expandable?.displaying;
        const pending = display();
        const currentDisplaying = expandable?.displaying;
        if (
          currentDisplaying &&
          typeof currentDisplaying === 'object' &&
          currentDisplaying !== previousDisplaying
        ) {
          this.displayingGenerations.set(currentDisplaying, generation);
        }
        return pending;
      });
    } finally {
      if (isSyncNav) {
        this.synchronousNavigationDepth = Math.max(0, this.synchronousNavigationDepth - 1);
      }
    }
    return operationPromise;
  }

  private isSameCfiPageTurn(
    operation: PendingNavigationOperation,
    previous: Location['start'] | null,
    next: Location,
  ): boolean {
    if (
      operation.origin !== 'page' ||
      !operation.initialPage ||
      previous?.cfi !== next.start.cfi ||
      previous.index !== next.start.index
    ) {
      return false;
    }
    // epub.js may report the same CFI and displayed page across adjacent columns.
    const page = this.locationPagePosition(next);
    return (
      page.pageCount === operation.initialPage.pageCount &&
      page.pageIndex !== operation.initialPage.pageIndex
    );
  }

  private completeNavigationOperation(operation: PendingNavigationOperation): void {
    operation.dispatched = true;
    operation.completed = true;
    operation.completedResizeRevision = this.resizeRevision;
    if (!operation.aborted && !operation.reportQueued && this.pendingNavigations[0] === operation) {
      const immediateLocation = this.readCurrentRenditionLocation();
      const baselineCfi = this.current?.start.cfi ?? operation.initialStart?.cfi ?? null;
      if (
        immediateLocation &&
        (immediateLocation.start.cfi !== baselineCfi ||
          this.isSameCfiPageTurn(operation, this.current?.start ?? null, immediateLocation) ||
          (operation.origin === 'return' &&
            operation.targetCfi !== null &&
            immediateLocation.start.cfi === operation.targetCfi))
      ) {
        this.applyRelocation?.(immediateLocation, true);
      }
    }
  }

  private async displayOperationAtGeneration(
    target: string,
    operation: PendingNavigationOperation,
    displayRequestId?: number,
  ): Promise<boolean> {
    for (
      let attempt = 0;
      attempt < MAX_RESIZE_DISPLAY_ATTEMPTS && this.isOperationActive(operation);
      attempt += 1
    ) {
      const rendition = this.rendition;
      if (!rendition) return false;
      if (attempt > 0) {
        operation.reportQueued = false;
      }
      if (!this.current?.start?.cfi && !rendition.location?.start?.cfi) {
        this.initialDisplayTarget = target;
      }
      const resizeRevisionBefore = this.resizeRevision;
      this.activeTargetOperations += 1;
      try {
        await this.runTrackedDisplayOperation(operation.generation, () => {
          const prevEnqueuing = this.enqueuingAwaitedDisplay;
          this.enqueuingAwaitedDisplay = true;
          try {
            return rendition.display(target);
          } finally {
            this.enqueuingAwaitedDisplay = prevEnqueuing;
          }
        });
        if (!this.isOperationActive(operation)) {
          this.markDisplayAborted(displayRequestId);
          return false;
        }
        if (this.resizeRevision !== resizeRevisionBefore) {
          if (!this.isCurrentLocationOperation(operation.generation)) {
            this.markDisplayAborted(displayRequestId);
            return false;
          }
          continue;
        }
        if (!this.hasDisplayedManagerView(rendition)) {
          this.markDisplayAborted(displayRequestId);
          return false;
        }
        return true;
      } catch (error) {
        if (this.spineSanitizerError) throw this.spineSanitizerError;
        if (!this.isOperationActive(operation)) {
          this.markDisplayAborted(displayRequestId);
          return false;
        }
        if (isAbortedViewDisplayError(error)) {
          if (
            this.isCurrentLocationOperation(operation.generation) &&
            this.resizeRevision !== resizeRevisionBefore
          ) {
            continue;
          }
          this.markDisplayAborted(displayRequestId);
          return false;
        }
        if (error instanceof DOMException && error.name === 'AbortError') {
          this.markDisplayAborted(displayRequestId);
        }
        throw error;
      } finally {
        this.activeTargetOperations = Math.max(0, this.activeTargetOperations - 1);
        if (this.activeTargetOperations === 0) this.flushPreReflowCaptures();
      }
    }
    this.markDisplayAborted(displayRequestId);
    return false;
  }

  private async navigateToTarget(
    target: string,
    rethrowErrors: boolean,
    origin: 'page' | 'jump' | 'return' | 'search' = 'jump',
    targetCfi: string | null = null,
    displayRequestId?: number,
  ): Promise<boolean> {
    if (this.pendingLayoutSync || this.pendingManagerResize) {
      this.flushPendingViewportResize(true);
    }
    const priorLocation = this.snapshotTargetLocation();
    const operation = this.enqueueNavigationOperation(origin, targetCfi);
    this.activeNavigationGeneration = operation.generation;
    try {
      return await this.runTargetOperation(operation.generation, priorLocation, true, async () => {
        const completed = await this.displayOperationAtGeneration(
          target,
          operation,
          displayRequestId,
        );
        if (completed) {
          this.completeNavigationOperation(operation);
        } else {
          this.cancelNavigationOperation(operation.generation, true);
          this.markDisplayAborted(displayRequestId);
        }
        return completed;
      });
    } catch (error) {
      const aborted =
        isAbortedViewDisplayError(error) ||
        (error instanceof DOMException && error.name === 'AbortError');
      this.cancelNavigationOperation(operation.generation, aborted);
      if (aborted) {
        this.markDisplayAborted(displayRequestId);
      }
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      if (rethrowErrors) throw error;
      return false;
    } finally {
      if (this.activeNavigationGeneration === operation.generation) {
        this.activeNavigationGeneration = null;
      }
      if (!this.hasPendingPageTurn()) {
        this.flushPendingViewportResize();
      }
    }
  }

  private async turnByDirection(direction: 'next' | 'previous'): Promise<void> {
    const priorLocation = this.snapshotTargetLocation();
    const operation = this.enqueueNavigationOperation('page');
    const generation = operation.generation;
    this.activeNavigationGeneration = generation;
    try {
      await this.runTargetOperation(generation, priorLocation, false, async () => {
        for (
          let attempt = 0;
          attempt < MAX_RESIZE_DISPLAY_ATTEMPTS && this.isOperationActive(operation);
          attempt += 1
        ) {
          const rendition = this.rendition;
          if (!rendition) {
            this.cancelNavigationOperation(generation, true);
            return;
          }
          if (attempt > 0) {
            operation.reportQueued = false;
          }

          if (priorLocation?.start?.cfi && this.areManagerViewsCleared(rendition)) {
            if (!this.isCurrentLocationOperation(generation)) {
              this.cancelNavigationOperation(generation, true);
              return;
            }
            operation.dispatched = false;
            operation.reportQueued = false;
            this.current ??= priorLocation;
            setWritableRenditionLocation(rendition, priorLocation);
            const restored = await this.displayAtGeneration(priorLocation.start.cfi, generation);
            if (!restored || !this.isOperationActive(operation)) {
              this.cancelNavigationOperation(generation, true);
              return;
            }
            const restoredStart =
              this.current?.start ?? this.rendition?.location?.start ?? priorLocation.start;
            operation.initialStart = { cfi: restoredStart.cfi, href: restoredStart.href };
            this.enqueueNavigationDispatchMarker(operation);
          }

          const beforeLocation = this.current ?? rendition.location ?? priorLocation;
          const beforePosition = beforeLocation?.start
            ? this.locationPagePosition(beforeLocation)
            : null;
          operation.initialPage = beforePosition;
          const attemptRevision = this.resizeRevision;
          const turn: NonNullable<ReaderSession['activeTurn']> = { abortedSection: null };
          this.activeTurn = turn;
          try {
            await this.runTrackedDisplayOperation(generation, () =>
              direction === 'next' ? rendition.next() : rendition.prev(),
            );
          } finally {
            if (this.activeTurn === turn) this.activeTurn = null;
          }
          if (!this.isOperationActive(operation)) {
            this.cancelNavigationOperation(generation, true);
            return;
          }

          const abortedSection = turn.abortedSection;
          if (abortedSection) {
            if (
              this.resizeRevision === attemptRevision ||
              !this.isCurrentLocationOperation(generation)
            ) {
              this.cancelNavigationOperation(generation, true);
              return;
            }
            operation.dispatched = true;
            operation.reportQueued = false;
            operation.initialStart ??= priorLocation?.start
              ? { cfi: priorLocation.start.cfi, href: priorLocation.start.href }
              : null;
            if (direction === 'previous') {
              this.pendingPreviousRetry = {
                generation,
                href: abortedSection.href,
                index: abortedSection.index,
              };
            }
            try {
              const completed = await this.displayOperationAtGeneration(
                abortedSection.href,
                operation,
              );
              if (completed) {
                this.completeNavigationOperation(operation);
              } else {
                this.cancelNavigationOperation(generation, true);
              }
            } finally {
              if (this.pendingPreviousRetry?.generation === generation) {
                this.pendingPreviousRetry = null;
              }
            }
            return;
          }

          if (
            this.resizeRevision !== attemptRevision &&
            priorLocation?.start?.cfi &&
            this.areManagerViewsCleared(rendition)
          ) {
            if (!this.isCurrentLocationOperation(generation)) {
              this.cancelNavigationOperation(generation, true);
              return;
            }
            continue;
          }

          const afterLocation = this.current ?? rendition.location ?? beforeLocation;
          const adjacentLinear = this.resolveAdjacentLinearTurnSection(
            beforeLocation,
            beforePosition,
            afterLocation,
            direction,
          );
          if (adjacentLinear) {
            operation.dispatched = true;
            operation.reportQueued = false;
            operation.initialStart ??= beforeLocation?.start
              ? { cfi: beforeLocation.start.cfi, href: beforeLocation.start.href }
              : null;
            if (direction === 'previous') {
              this.pendingPreviousRetry = {
                generation,
                href: adjacentLinear.href,
                index: adjacentLinear.index,
              };
            }
            try {
              const completed = await this.displayOperationAtGeneration(
                adjacentLinear.href,
                operation,
              );
              if (
                completed &&
                direction === 'previous' &&
                this.pendingPreviousRetry?.generation === generation
              ) {
                this.pendingPreviousRetry = null;
                const landed = await this.readRenderedLocation();
                if (
                  landed?.start &&
                  this.matchesSpineHref(landed.start.href, adjacentLinear.href)
                ) {
                  const { pageIndex, pageCount } = this.locationPagePosition(landed);
                  const manager = (
                    rendition as unknown as {
                      manager?: {
                        container?: HTMLElement;
                        scrollTop?: number;
                        layout?: { delta?: number; height?: number };
                        views?: { first?: () => { width?: () => number } | undefined };
                        moveTo?: (offset: { left: number; top: number }, width?: number) => void;
                      };
                    }
                  ).manager;
                  if (this.isScrolledFlow()) {
                    const container = manager?.container ?? this.bindEpubContainer();
                    const pageHeight = container
                      ? this.resolveScrolledPageHeight(container, manager)
                      : 0;
                    if (container && pageHeight > 0 && container.scrollHeight > pageHeight) {
                      const targetTop = Math.max(0, container.scrollHeight - pageHeight);
                      if (targetTop !== container.scrollTop) {
                        operation.reportQueued = false;
                        if (!operation.aborted && !this.pendingNavigations.includes(operation)) {
                          this.pendingNavigations.unshift(operation);
                        }
                        container.scrollTop = targetTop;
                        if (manager) manager.scrollTop = targetTop;
                        this.lockedScrollTop = targetTop;
                        await rendition.reportLocation?.();
                      }
                    }
                  } else {
                    const delta = manager?.layout?.delta ?? 0;
                    if (
                      pageCount > 1 &&
                      pageIndex < pageCount - 1 &&
                      delta > 0 &&
                      typeof manager?.moveTo === 'function'
                    ) {
                      const viewWidth = manager.views?.first?.()?.width?.() ?? pageCount * delta;
                      operation.reportQueued = false;
                      if (!operation.aborted && !this.pendingNavigations.includes(operation)) {
                        this.pendingNavigations.unshift(operation);
                      }
                      manager.moveTo({ left: (pageCount - 1) * delta, top: 0 }, viewWidth);
                      await rendition.reportLocation?.();
                    }
                  }
                }
              }
              if (completed) {
                this.completeNavigationOperation(operation);
              } else {
                this.cancelNavigationOperation(generation, true);
              }
            } finally {
              if (this.pendingPreviousRetry?.generation === generation) {
                this.pendingPreviousRetry = null;
              }
            }
            return;
          }

          this.completeNavigationOperation(operation);
          return;
        }
        this.cancelNavigationOperation(generation, true);
      });
    } catch (error) {
      const aborted =
        isAbortedViewDisplayError(error) ||
        (error instanceof DOMException && error.name === 'AbortError');
      this.cancelNavigationOperation(generation, aborted);
      throw error;
    } finally {
      if (this.activeNavigationGeneration === generation) {
        this.activeNavigationGeneration = null;
      }
      if (!this.hasPendingPageTurn()) {
        this.flushPendingViewportResize();
      }
    }
  }

  private resolveCurrentLocation(): Location | null {
    const known = this.current ?? this.rendition?.location ?? null;
    if (known?.start?.cfi) return known;
    const readyLocation = this.readCurrentRenditionLocation();
    if (readyLocation) return readyLocation;
    if (!this.isRenditionManagerReady()) return null;
    const rendition = this.rendition as (Rendition & { currentLocation?: () => unknown }) | null;
    if (typeof rendition?.currentLocation !== 'function') return null;
    try {
      const live = rendition.currentLocation();
      if (
        live &&
        typeof live === 'object' &&
        !('then' in live) &&
        'start' in live &&
        live.start &&
        typeof live.start === 'object' &&
        'cfi' in live.start &&
        typeof live.start.cfi === 'string' &&
        live.start.cfi.length > 0
      ) {
        return live as unknown as Location;
      }
    } catch {
      // Ignore live location lookup errors while views are mid-transition.
    }
    return null;
  }

  private focusLinkDestination(operation: PendingLinkOperation): void {
    if (
      Boolean((this.viewportTarget as (HTMLElement & { inert?: boolean }) | null)?.inert) ||
      this.viewportTarget?.closest('[inert], [aria-hidden="true"]')
    ) {
      return;
    }
    const contentsList = this.getContentsForSection(
      operation.targetSectionHref,
      this.current?.start?.index,
    );
    if (operation.targetFragment) {
      for (const contents of contentsList) {
        const doc = contents.document;
        if (!doc) continue;
        const target = findFragmentElement(doc, operation.targetFragment);
        if (target && this.focusContentElement(target, contents)) {
          return;
        }
      }
    }
    for (const contents of contentsList) {
      const body = contents.document?.body;
      if (body && this.focusContentElement(body, contents)) {
        return;
      }
    }
    const fallbackFrame = this.viewportTarget?.querySelector<HTMLElement>('iframe') ?? null;
    fallbackFrame?.focus({ preventScroll: true });
  }

  private findReturnLinkElement(
    contents: Contents,
    target: ReaderLinkReturnTarget,
  ): HTMLElement | null {
    const doc = contents.document;
    if (!doc) return null;

    if (target.linkId) {
      const byId = doc.getElementById(target.linkId) as HTMLElement | null;
      if (byId?.matches?.(FOCUSABLE_LINK_SELECTOR)) return byId;
    }

    if (target.linkCfi) {
      const range = this.resolveSingleCfiRange(target.linkCfi, contents);
      if (range) {
        const startElement =
          range.startContainer.nodeType === Node.ELEMENT_NODE
            ? (range.startContainer as Element)
            : range.startContainer.parentElement;
        const closestLink = startElement?.closest?.(FOCUSABLE_LINK_SELECTOR) as HTMLElement | null;
        if (closestLink) return closestLink;
        if (range.startContainer.nodeType === Node.ELEMENT_NODE) {
          const offsetChild = range.startContainer.childNodes[range.startOffset];
          if (offsetChild?.nodeType === Node.ELEMENT_NODE) {
            const childLink = (offsetChild as Element).closest?.(
              FOCUSABLE_LINK_SELECTOR,
            ) as HTMLElement | null;
            if (childLink) return childLink;
          }
        }
        const nestedLink = startElement?.querySelector?.<HTMLElement>(FOCUSABLE_LINK_SELECTOR);
        if (nestedLink) return nestedLink;
      }
    }

    if (target.linkHref) {
      const linkState = this.getOrCreateContentLinkState(contents);
      const sourceLinks = linkState
        ? linkState.links.filter((candidate): candidate is HTMLElement =>
            Boolean(candidate.matches?.(FOCUSABLE_LINK_SELECTOR)),
          )
        : Array.from(doc.querySelectorAll<HTMLElement>(FOCUSABLE_LINK_SELECTOR));
      const candidates = sourceLinks.filter(
        (candidate) => (candidate.getAttribute('href') ?? '').trim() === target.linkHref,
      );
      if (candidates.length > 0) {
        const metrics = this.getViewportMetrics(contents);
        if (metrics) {
          const visible = candidates.find((candidate) =>
            this.isElementVisibleInViewport(candidate, contents, metrics),
          );
          if (visible) return visible;
        }
        return candidates[0] ?? null;
      }
    }

    return null;
  }

  private focusContentElement(element: HTMLElement, contents: Contents): boolean {
    const doc = contents.document;
    if (!doc || !element.isConnected) return false;

    const frame = contents.window?.frameElement as HTMLElement | null | undefined;
    if (frame?.isConnected) {
      frame.focus({ preventScroll: true });
    }

    const needsTemporaryTabIndex =
      !element.hasAttribute('tabindex') && !element.matches(NATIVELY_FOCUSABLE_SELECTOR);
    if (needsTemporaryTabIndex) {
      this.runInternalLightSurfaceWrite(doc, () => {
        element.setAttribute('tabindex', '-1');
      });
      let cleaned = false;
      const cleanupTemporaryTabIndex = () => {
        if (cleaned) return;
        cleaned = true;
        element.removeEventListener('blur', cleanupTemporaryTabIndex);
        if (
          !element.hasAttribute(SAVED_TABINDEX_ATTR) &&
          element.getAttribute('tabindex') === '-1'
        ) {
          this.runInternalLightSurfaceWrite(doc, () => {
            element.removeAttribute('tabindex');
          });
        }
      };
      element.addEventListener('blur', cleanupTemporaryTabIndex);
      this.addContentCleanup(contents, cleanupTemporaryTabIndex);
    }

    const container = this.bindEpubContainer(contents);
    const savedScrollLeft = this.lockedScrollLeft;
    const savedScrollTop = this.lockedScrollTop;
    this.aligningFocusTarget = element;
    try {
      element.focus({ preventScroll: true });
    } finally {
      this.aligningFocusTarget = null;
    }
    if (container && !this.isProgrammaticScrollAllowed()) {
      if (container.scrollLeft !== savedScrollLeft) {
        container.scrollLeft = savedScrollLeft;
      }
      if (container.scrollTop !== savedScrollTop) {
        container.scrollTop = savedScrollTop;
      }
    }
    this.syncVisibleColumnLinks();
    return doc.defaultView
      ? doc.activeElement === element
      : !element.closest('[hidden], [inert], [aria-hidden="true"]');
  }

  private beginRestoreOperation(): number {
    this.cancelPendingSelections();
    this.locationGeneration += 1;
    this.lastRestoreGeneration = this.locationGeneration;
    this.reflowAnchorCfi = null;
    this.illustrationGeneration += 1;
    this.footnoteGeneration += 1;
    this.activeJump = null;
    this.pendingJumpOperation = null;
    this.settledJumpLocation = null;
    this.pendingLinkOperation = null;
    this.pendingReports.length = 0;
    this.clearPendingUserNavigation(true);
    this.flushPendingViewportResize();
    return this.locationGeneration;
  }

  private beginJumpOperation(): number {
    this.cancelPendingSelections();
    this.locationGeneration += 1;
    this.reflowAnchorCfi = null;
    this.illustrationGeneration += 1;
    this.footnoteGeneration += 1;
    this.activeJump = null;
    this.pendingJumpOperation = null;
    this.settledJumpLocation = null;
    this.pendingLinkOperation = null;
    this.pendingReports.length = 0;
    this.clearPendingUserNavigation(true);
    this.flushPendingViewportResize();
    return this.locationGeneration;
  }

  private enqueueNavigationOperation(
    origin: Exclude<ReaderLocationOrigin, 'restore'>,
    targetCfi: string | null = null,
  ): PendingNavigationOperation {
    this.cancelPendingSelections();
    this.illustrationGeneration += 1;
    this.footnoteGeneration += 1;
    while (
      this.pendingNavigations.length > 0 &&
      this.pendingNavigations[0]!.completed &&
      this.pendingNavigations[0]!.sawPostCompleteSameCfi
    ) {
      this.pendingNavigations.shift();
    }
    const start =
      this.current?.start ??
      this.rendition?.location?.start ??
      this.readCurrentRenditionLocation()?.start;
    this.locationGeneration += 1;
    this.reflowAnchorCfi = null;
    // Any new navigation leaves the shown search hit; displayCfi(…, 'search') re-arms it.
    this.searchAnchorCfi = null;
    this.activeJump = null;
    this.pendingJumpOperation = null;
    this.settledJumpLocation = null;
    this.pendingLinkOperation = null;
    const operation: PendingNavigationOperation = {
      generation: this.locationGeneration,
      origin,
      initialStart: start ? { cfi: start.cfi, href: start.href } : null,
      targetCfi,
      dispatched: false,
      completed: false,
      completedResizeRevision: null,
      sawPostCompleteSameCfi: false,
      reportQueued: false,
      aborted: false,
      coalescedCfi: null,
    };
    this.pendingNavigations.push(operation);
    this.enqueueNavigationDispatchMarker(operation);
    return operation;
  }

  private cancelNavigationOperation(generation: number, aborted = false): void {
    const index = this.pendingNavigations.findIndex(
      (operation) => operation.generation === generation,
    );
    if (index < 0) return;
    const [removed] = this.pendingNavigations.splice(index, 1);
    if (removed && aborted) {
      removed.aborted = true;
    }
  }

  private clearPendingUserNavigation(aborted = false): void {
    if (aborted) {
      for (const operation of this.pendingNavigations) {
        operation.aborted = true;
      }
    }
    this.pendingNavigations.length = 0;
  }

  private sectionHrefForContents(contents?: Contents): string | null {
    if (!contents || typeof contents.sectionIndex !== 'number') return null;
    return this.getSpine().sections[contents.sectionIndex]?.href ?? null;
  }

  private canonicalizeLocationHref(rawHref: string): string {
    const { indexes, hrefs } = this.getSpine();
    const matched = indexes.has(rawHref) ? rawHref : (matchSpineHref(rawHref, hrefs) ?? rawHref);
    return canonicalSectionHref(matched);
  }

  private resolveLinkDisplayTarget(
    rawHref: string,
    contents?: Contents,
  ): { resolvedTarget: string; targetSectionHref: string } {
    const trimmed = rawHref.trim();
    const sourceSectionHref =
      this.sectionHrefForContents(contents) ??
      this.current?.start.href ??
      this.rendition?.location?.start.href ??
      null;
    if (trimmed.startsWith('#')) {
      const spineById = (
        this.book.spine as typeof this.book.spine & {
          spineById?: Record<string, number | undefined>;
        }
      ).spineById;
      const spineIdIndex = spineById?.[trimmed.slice(1)];
      if (spineIdIndex !== undefined) {
        const spineHref = this.getSpine().sections[spineIdIndex]?.href ?? '';
        return {
          resolvedTarget: trimmed,
          targetSectionHref: spineHref ? this.canonicalizeLocationHref(spineHref) : '',
        };
      }
      const resolvedTarget = resolveDisplayHref(
        trimmed,
        this.navigationBasePath(),
        this.getSpine().hrefs,
        sourceSectionHref,
      );
      const targetSectionHref = sourceSectionHref
        ? this.canonicalizeLocationHref(sourceSectionHref)
        : this.canonicalizeLocationHref(resolvedTarget);
      return { resolvedTarget, targetSectionHref };
    }

    if (sourceSectionHref) {
      const sectionDir = directorySegments(sourceSectionHref);
      if (sectionDir.length > 0) {
        const { path, fragment } = splitEpubHref(trimmed);
        const relativeCandidate = normalizeEpubPath(path, sectionDir);
        const matchedRelative = relativeCandidate
          ? matchSpineHref(relativeCandidate, this.getSpine().hrefs)
          : null;
        if (matchedRelative !== null) {
          return {
            resolvedTarget: `${matchedRelative}${fragment}`,
            targetSectionHref: this.canonicalizeLocationHref(matchedRelative),
          };
        }
      }
    }

    const resolvedTarget = this.resolveDisplayTarget(trimmed);
    return {
      resolvedTarget,
      targetSectionHref: this.canonicalizeLocationHref(resolvedTarget),
    };
  }

  private computeLinkAnchorRect(
    link: Element,
    contents: Contents | undefined,
  ): FootnoteAnchorRect | null {
    const shell = this.tapBoundsTarget ?? this.viewportTarget;
    if (!shell || typeof shell.getBoundingClientRect !== 'function') return null;
    const shellRect = shell.getBoundingClientRect();

    let linkRect: DOMRect | null = null;
    if (typeof link.getBoundingClientRect === 'function') {
      const candidate = link.getBoundingClientRect();
      if (candidate.width > 0 || candidate.height > 0) {
        linkRect = candidate;
      }
    }
    if (!linkRect && typeof link.getClientRects === 'function') {
      for (const rect of [...link.getClientRects()]) {
        if (rect.width > 0 || rect.height > 0) {
          linkRect = rect;
          break;
        }
      }
    }
    if (!linkRect) return null;

    const frame = contents?.window?.frameElement as HTMLElement | null | undefined;
    let frameLeft = shellRect.left;
    let frameTop = shellRect.top;
    if (frame && typeof frame.getBoundingClientRect === 'function') {
      const frameRect = frame.getBoundingClientRect();
      frameLeft = frameRect.left;
      frameTop = frameRect.top;
      const container = (contents ? this.bindEpubContainer(contents) : null) ?? this.epubContainer;
      if (container && typeof container.getBoundingClientRect === 'function') {
        const containerRect = container.getBoundingClientRect();
        const rawLeft = frameRect.left - containerRect.left;
        const rawTop = frameRect.top - containerRect.top;
        if (
          container.scrollLeft !== 0 &&
          Math.abs(rawLeft - (frame.offsetLeft || 0)) < VIEWPORT_RECT_EPSILON
        ) {
          frameLeft = containerRect.left + (frame.offsetLeft || 0) - container.scrollLeft;
        }
        if (
          container.scrollTop !== 0 &&
          Math.abs(rawTop - (frame.offsetTop || 0)) < VIEWPORT_RECT_EPSILON
        ) {
          frameTop = containerRect.top + (frame.offsetTop || 0) - container.scrollTop;
        }
      }
    }

    const left = frameLeft + linkRect.left - shellRect.left;
    const top = frameTop + linkRect.top - shellRect.top;
    const width = Math.max(0, linkRect.width);
    const height = Math.max(0, linkRect.height);
    if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
    return {
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
    };
  }

  private async extractSanitizedFootnoteHtml(
    targetElement: Element,
    options: {
      sourceLinkId?: string | undefined;
      sourceSectionHref?: string | undefined;
      targetSectionHref?: string | undefined;
    },
  ): Promise<{ html: string; text: string } | null> {
    if (typeof document === 'undefined' || !document.implementation?.createHTMLDocument) {
      return null;
    }
    const scratchDoc = document.implementation.createHTMLDocument('');
    cloneFootnoteTargetIntoBody(targetElement, scratchDoc);
    stripFootnoteBacklinks(scratchDoc.body, options);

    const book = this.book as unknown as EpubBookLike;
    const resources = book.resources;
    const manifestAssets =
      book.archived && resources
        ? buildManifestAssetLookup(resources, resources.settings?.resolver)
        : null;
    const archiveSectionUrl =
      manifestAssets && options.targetSectionHref
        ? resolveArchiveUrl(options.targetSectionHref, '/')
        : null;

    await sanitizeEpubDocument(scratchDoc, this.stylesheetCache, undefined, {
      fallbackLanguage: resolveBookPrimaryLanguage(book),
      ...(manifestAssets && archiveSectionUrl
        ? {
            resolveAssetUrl: (reference: string) => {
              const assetUrl = resolveArchiveUrl(reference, archiveSectionUrl.pathname);
              return assetUrl ? manifestAssets.lookup(assetUrl.pathname) : undefined;
            },
          }
        : {}),
    });

    return finalizeFootnoteFragment(scratchDoc.body, (value, kind) =>
      isSafeEpubReference(value, kind, scratchDoc.baseURI),
    );
  }

  private proceedWithLinkNavigation(
    details: {
      originCfi: string;
      originHref: string;
      linkId: string;
      linkCfi: string | null;
      linkHref: string;
      resolvedTarget: string;
      targetSectionHref: string;
      targetFragment: { decoded: string; raw: string } | null;
    },
    driveDisplay: boolean,
  ): void {
    if (this.destroyed) return;
    this.cancelPendingSelections();
    this.locationGeneration += 1;
    this.illustrationGeneration += 1;
    this.footnoteGeneration += 1;
    this.reflowAnchorCfi = null;
    this.activeJump = null;
    this.pendingJumpOperation = null;
    this.settledJumpLocation = null;
    this.clearPendingUserNavigation(true);
    if (driveDisplay) {
      this.flushPendingViewportResize();
    }
    this.nextLinkOperationId += 1;
    const operation: PendingLinkOperation = {
      id: this.nextLinkOperationId,
      generation: this.locationGeneration,
      startCfi: details.originCfi,
      destinationHref: details.linkHref,
      resolvedTarget: details.resolvedTarget,
      targetSectionHref: details.targetSectionHref,
      targetFragment: details.targetFragment,
      returnTarget: {
        cfi: details.originCfi,
        href: details.originHref,
        ...(details.linkId ? { linkId: details.linkId } : {}),
        ...(details.linkCfi ? { linkCfi: details.linkCfi } : {}),
        ...(details.linkHref ? { linkHref: details.linkHref } : {}),
      },
      displayControlled: driveDisplay,
      activeAttemptId: 1,
      startedAttemptId: 0,
      invokingAttemptId: 0,
      settledAttemptId: 0,
    };
    this.pendingLinkOperation = operation;
    if (driveDisplay) {
      void this.executeLinkNavigation(operation, operation.activeAttemptId);
    }
  }

  private async tryOpenFootnotePopover(
    link: Element,
    contents: Contents | undefined,
    details: {
      originCfi: string;
      originHref: string;
      linkId: string;
      linkCfi: string | null;
      linkHref: string;
      resolvedTarget: string;
      targetSectionHref: string;
      targetFragment: { decoded: string; raw: string };
    },
    driveDisplay: boolean,
    generation: number,
  ): Promise<void> {
    const fallbackToNavigation = () => {
      if (this.destroyed || this.footnoteGeneration !== generation) return;
      this.proceedWithLinkNavigation(details, driveDisplay);
    };

    const callback = this.onFootnotePopover;
    if (!callback) {
      fallbackToNavigation();
      return;
    }

    const refHasSemantic = isFootnoteRefElement(link);
    const sourceSectionHref = this.sectionHrefForContents(contents) ?? details.originHref;
    const isSameSection =
      Boolean(contents?.document) &&
      this.canonicalizeLocationHref(sourceSectionHref) ===
        this.canonicalizeLocationHref(details.targetSectionHref);

    const anchor = this.computeLinkAnchorRect(link, contents);
    if (!anchor) {
      fallbackToNavigation();
      return;
    }

    let extracted: { html: string; text: string } | null = null;
    if (isSameSection && contents?.document) {
      const fragmentEl = findFragmentElement(contents.document, details.targetFragment);
      const targetEl = fragmentEl ? resolveFootnoteTargetElement(fragmentEl, refHasSemantic) : null;
      if (!targetEl) {
        fallbackToNavigation();
        return;
      }
      try {
        extracted = await this.extractSanitizedFootnoteHtml(targetEl, {
          sourceLinkId: details.linkId || undefined,
          sourceSectionHref,
          targetSectionHref: details.targetSectionHref,
        });
      } catch {
        // Fall through to navigation fallback when sanitization fails.
      }
    } else {
      const targetSection = this.findSpineSectionByHref(details.targetSectionHref);
      if (!targetSection) {
        fallbackToNavigation();
        return;
      }
      const wasLoaded = Boolean(targetSection.contents || targetSection.document);
      try {
        if (!targetSection.document) {
          if (typeof targetSection.load !== 'function' || typeof this.book.load !== 'function') {
            fallbackToNavigation();
            return;
          }
          const request = this.book.load.bind(this.book) as (url: string) => Promise<Document>;
          await targetSection.load(request);
        }
        if (this.destroyed || this.footnoteGeneration !== generation) return;
        const targetDoc = targetSection.document;
        const fragmentEl = targetDoc
          ? findFragmentElement(targetDoc, details.targetFragment)
          : null;
        const targetEl = fragmentEl
          ? resolveFootnoteTargetElement(fragmentEl, refHasSemantic)
          : null;
        if (!targetEl) {
          fallbackToNavigation();
          return;
        }
        extracted = await this.extractSanitizedFootnoteHtml(targetEl, {
          sourceLinkId: details.linkId || undefined,
          sourceSectionHref,
          targetSectionHref: details.targetSectionHref,
        });
      } catch {
        // Fall through to navigation fallback when cross-section load or sanitization fails.
      } finally {
        this.unloadTemporarySection(targetSection, wasLoaded);
      }
    }

    if (this.destroyed || this.footnoteGeneration !== generation) return;
    if (!extracted) {
      fallbackToNavigation();
      return;
    }

    this.nextFootnotePopoverId += 1;
    const opener =
      typeof (link as HTMLElement).focus === 'function' ? (link as FocusableTarget) : null;
    const popover: ReaderFootnotePopover = {
      id: this.nextFootnotePopoverId,
      html: extracted.html,
      label: extractFootnoteLabel(link),
      anchor,
      jump: () => {
        if (this.destroyed) return;
        this.proceedWithLinkNavigation(details, true);
      },
    };
    this.onFootnotePopover?.(popover, opener);
  }

  private findSpineSectionByHref(targetSectionHref: string): SpineSection | null {
    const canonicalTarget = this.canonicalizeLocationHref(targetSectionHref);
    for (const section of this.getSpine().sections) {
      if (this.canonicalizeLocationHref(section.href) === canonicalTarget) {
        return section;
      }
    }
    return null;
  }

  private activateContentLink(
    link: Element,
    contents: Contents | undefined,
    driveDisplay: boolean,
  ): void {
    const linkHref = link.getAttribute('href')?.trim() ?? '';
    if (!linkHref || !isSafeEpubReference(linkHref, 'link')) return;
    const currentStart = this.resolveCurrentLocation()?.start ?? null;
    const contentSectionHref = this.sectionHrefForContents(contents);
    const linkCfi = contents?.document ? this.cfiForElement(link, contents) : null;
    const startMatchesContents = Boolean(
      currentStart &&
      (!contentSectionHref ||
        this.canonicalizeLocationHref(currentStart.href) ===
          this.canonicalizeLocationHref(contentSectionHref)),
    );
    let originCfi: string | null = null;
    let originHref: string | null = null;
    if (startMatchesContents && currentStart) {
      originCfi = currentStart.cfi;
      originHref = currentStart.href;
    } else if (contentSectionHref && (linkCfi || currentStart?.cfi)) {
      originCfi = linkCfi ?? currentStart!.cfi;
      originHref = contentSectionHref;
    } else if (currentStart) {
      originCfi = currentStart.cfi;
      originHref = currentStart.href;
    }
    if (!originCfi || !originHref) return;

    const linkId = link.getAttribute('id')?.trim() ?? '';
    const { resolvedTarget, targetSectionHref } = this.resolveLinkDisplayTarget(linkHref, contents);
    const targetFragment = extractFragmentParts(linkHref) ?? extractFragmentParts(resolvedTarget);
    const details = {
      originCfi,
      originHref,
      linkId,
      linkCfi,
      linkHref,
      resolvedTarget,
      targetSectionHref,
      targetFragment,
    };

    if (this.onFootnotePopover && targetFragment) {
      const refHasSemantic = isFootnoteRefElement(link);
      const sourceSectionHref = contentSectionHref ?? originHref;
      const isSameSection =
        Boolean(contents?.document) &&
        this.canonicalizeLocationHref(sourceSectionHref) ===
          this.canonicalizeLocationHref(targetSectionHref);

      if (isSameSection && contents?.document) {
        const fragmentEl = findFragmentElement(contents.document, targetFragment);
        const targetEl = fragmentEl
          ? resolveFootnoteTargetElement(fragmentEl, refHasSemantic)
          : null;
        if (targetEl) {
          this.footnoteGeneration += 1;
          void this.tryOpenFootnotePopover(
            link,
            contents,
            { ...details, targetFragment },
            driveDisplay,
            this.footnoteGeneration,
          );
          return;
        }
        this.proceedWithLinkNavigation(details, driveDisplay);
        return;
      }

      const targetSection = this.findSpineSectionByHref(targetSectionHref);
      const canInspectCrossSection = Boolean(
        targetSection &&
        (targetSection.document ||
          (typeof targetSection.load === 'function' && typeof this.book.load === 'function')),
      );
      if (canInspectCrossSection) {
        this.footnoteGeneration += 1;
        void this.tryOpenFootnotePopover(
          link,
          contents,
          { ...details, targetFragment },
          driveDisplay,
          this.footnoteGeneration,
        );
        return;
      }
    }

    this.proceedWithLinkNavigation(details, driveDisplay);
  }

  private async executeLinkNavigation(
    operation: PendingLinkOperation,
    attemptId: number,
  ): Promise<void> {
    let currentAttemptId = attemptId;
    while (
      this.pendingLinkOperation === operation &&
      operation.activeAttemptId === currentAttemptId &&
      this.isCurrentLocationOperation(operation.generation)
    ) {
      const rendition = this.rendition;
      if (!rendition) return;
      const resizeRevisionBefore = this.resizeRevision;
      try {
        await this.runDisplayOperation(async () => {
          operation.startedAttemptId = currentAttemptId;
          operation.invokingAttemptId = currentAttemptId;
          const prevEnqueuing = this.enqueuingAwaitedDisplay;
          this.enqueuingAwaitedDisplay = true;
          let displayPromise: Promise<unknown>;
          try {
            displayPromise = rendition.display(operation.resolvedTarget);
          } finally {
            this.enqueuingAwaitedDisplay = prevEnqueuing;
            if (operation.invokingAttemptId === currentAttemptId) {
              operation.invokingAttemptId = 0;
            }
          }
          await displayPromise;
          if (
            this.pendingLinkOperation === operation &&
            operation.activeAttemptId === currentAttemptId &&
            this.isCurrentLocationOperation(operation.generation)
          ) {
            operation.settledAttemptId = currentAttemptId;
          }
        });
        return;
      } catch (error) {
        if (
          this.pendingLinkOperation !== operation ||
          !this.isCurrentLocationOperation(operation.generation)
        ) {
          return;
        }
        if (operation.activeAttemptId !== currentAttemptId) {
          return;
        }
        if (
          currentAttemptId < MAX_RESIZE_DISPLAY_ATTEMPTS &&
          isAbortedViewDisplayError(error) &&
          this.resizeRevision !== resizeRevisionBefore
        ) {
          currentAttemptId = operation.activeAttemptId + 1;
          operation.activeAttemptId = currentAttemptId;
          operation.settledAttemptId = 0;
          continue;
        }
        this.pendingLinkOperation = null;
        return;
      }
    }
  }

  private matchPendingLinkRelocation(location: Location): PendingLinkOperation | null {
    const operation = this.pendingLinkOperation;
    if (!operation) return null;
    if (!this.isCurrentLocationOperation(operation.generation)) {
      this.pendingLinkOperation = null;
      return null;
    }
    if (this.inResizeExecution) return null;

    if (operation.displayControlled) {
      const displayStarted = operation.startedAttemptId === operation.activeAttemptId;
      const displaySettled =
        operation.settledAttemptId === operation.activeAttemptId ||
        operation.invokingAttemptId === operation.activeAttemptId;
      if (!displayStarted || !displaySettled) return null;
    } else if (operation.startCfi && location.start.cfi === operation.startCfi) {
      return null;
    }

    const locationSectionHref = this.canonicalizeLocationHref(location.start.href);
    if (operation.targetSectionHref && locationSectionHref !== operation.targetSectionHref) {
      return null;
    }

    const targetContents = this.getContentsForSection(
      operation.targetSectionHref,
      location.start.index,
    );
    if (operation.targetFragment) {
      for (const contents of targetContents) {
        const doc = contents.document;
        if (!doc) continue;
        const targetElement = findFragmentElement(doc, operation.targetFragment);
        if (!targetElement) continue;
        const metrics = this.getViewportMetrics(contents);
        if (metrics && this.getElementRects(targetElement).length > 0) {
          if (!this.isElementVisibleInViewport(targetElement, contents, metrics)) {
            return null;
          }
          const startRange = this.resolveSingleCfiRange(location.start.cfi, contents);
          const startElement = startRange
            ? startRange.startContainer.nodeType === Node.ELEMENT_NODE
              ? (startRange.startContainer as Element)
              : startRange.startContainer.parentElement
            : null;
          if (
            startElement &&
            this.getElementRects(startElement).length > 0 &&
            !this.isElementVisibleInViewport(startElement, contents, metrics)
          ) {
            return null;
          }
        }
        break;
      }
    } else if (location.start.displayed.page > 1) {
      return null;
    }

    return operation;
  }

  private hasPendingPageTurn(): boolean {
    return this.pendingNavigations.some(
      (operation) => !operation.aborted && operation.origin === 'page',
    );
  }

  private hasUncompletedPendingPageTurn(): boolean {
    return this.pendingNavigations.some(
      (operation) => !operation.aborted && !operation.completed && operation.origin === 'page',
    );
  }

  /**
   * Records that a relocation has been processed for the queued head when it
   * is a completed page turn. Such a turn stays queued until the next
   * navigation enqueues, so a viewport resize arriving after that relocation
   * (e.g. the status-bar pin releasing when controls hide) would otherwise
   * defer behind it forever with no later relocation left to flush it.
   */
  private markHeadSawPostCompleteRelocation(): void {
    const head = this.pendingNavigations[0];
    if (head && head.origin === 'page' && head.completed && !head.aborted) {
      head.sawPostCompleteSameCfi = true;
    }
  }

  private isCurrentLocationOperation(generation: number): boolean {
    return generation === this.locationGeneration && this.rendition !== null;
  }

  private flushPreReflowCaptures(): void {
    for (const capture of [...this.pendingPreReflowCaptures]) {
      capture();
    }
  }

  private trackReflowDisplayPromise(rendition: Rendition, promise: Promise<unknown>): void {
    const token = Symbol('reflow');
    this.activeReflowTokens.add(token);
    const release = () => {
      this.activeReflowTokens.delete(token);
    };
    const hasTaskQueue = 'q' in (rendition as object);
    const scheduleRelease = () => {
      if (!hasTaskQueue) {
        release();
        return;
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => release());
      } else {
        setTimeout(release, 0);
      }
    };
    promise.then(scheduleRelease, release);
  }

  private preserveCfi(pageStartCfi: string, generation: number): void {
    const rendition = this.rendition;
    if (
      !rendition ||
      !this.isCurrentLocationOperation(generation) ||
      this.hasPendingUserNavigation()
    ) {
      return;
    }
    // Keep a search hit on screen across reflows: re-anchoring to the old page-start
    // CFI lets the hit slide onto the next page once the new layout settles.
    const cfi = this.searchAnchorCfi ?? pageStartCfi;
    this.settledJumpLocation = null;
    const manager = this.getManager();
    if (!manager || !this.isLayoutUpToDate(manager)) {
      this.expandActiveViews(rendition);
    }
    this.syncVisibleColumnLinks();
    const displayPromise = this.runDisplayOperation(() => rendition.display(cfi));
    this.trackReflowDisplayPromise(rendition, displayPromise);
    void displayPromise.catch(() => {
      // The current passage may disappear while a reflow is being applied.
    });
  }

  private getManager(): EpubManagerLike | null {
    const rendition = this.rendition as (Rendition & { manager?: EpubManagerLike }) | null;
    return rendition?.manager ?? null;
  }

  private getAppearanceLayoutSignature(value: Appearance | null = this.appearance): string {
    if (!value) return '';
    return [
      value.columns,
      value.fontFamily,
      value.fontSize,
      value.lineHeight,
      value.margin,
      value.bottomMargin,
      value.paragraphSpacing,
      value.letterSpacing,
      value.wordSpacing,
      value.textIndent,
      value.alignment,
      value.publisherStyles ? 1 : 0,
      value.hyphenation ? 1 : 0,
    ].join('|');
  }

  private isLayoutUpToDate(manager: EpubManagerLike): boolean {
    if (!this.appliedLayoutState || !manager._stageSize) return false;
    const stageWidth = Math.floor(manager._stageSize.width ?? 0);
    const stageHeight = Math.floor(manager._stageSize.height ?? 0);
    if (stageWidth <= 0 || stageHeight <= 0) return false;
    const viewportWidth = this.viewportSize?.width ?? 0;
    const viewportHeight = this.viewportSize?.height ?? 0;
    const expectedGap =
      typeof (manager.settings as { gap?: number } | undefined)?.gap === 'number'
        ? (manager.settings as { gap: number }).gap
        : (manager.layout?.gap ?? 0);
    return (
      this.appliedLayoutState.stageWidth === stageWidth &&
      this.appliedLayoutState.stageHeight === stageHeight &&
      this.appliedLayoutState.viewportWidth === viewportWidth &&
      this.appliedLayoutState.viewportHeight === viewportHeight &&
      this.appliedLayoutState.gap === expectedGap &&
      this.appliedLayoutState.divisor === (manager.layout?.divisor ?? 1) &&
      this.appliedLayoutState.columnWidth === (manager.layout?.columnWidth ?? 0) &&
      this.appliedLayoutState.appearanceKey === this.getAppearanceLayoutSignature()
    );
  }

  private recordAppliedLayoutState(manager: EpubManagerLike): void {
    const stageWidth = Math.floor(manager._stageSize?.width ?? 0);
    const stageHeight = Math.floor(manager._stageSize?.height ?? 0);
    if (stageWidth > 0 && stageHeight > 0) {
      this.appliedLayoutState = {
        stageWidth,
        stageHeight,
        viewportWidth: this.viewportSize?.width ?? 0,
        viewportHeight: this.viewportSize?.height ?? 0,
        gap: manager.layout?.gap ?? 0,
        divisor: manager.layout?.divisor ?? 1,
        columnWidth: manager.layout?.columnWidth ?? 0,
        appearanceKey: this.getAppearanceLayoutSignature(),
      };
    } else {
      this.appliedLayoutState = null;
    }
  }

  private installRenditionHooks(): void {
    const rendition = this.rendition as
      | (Rendition & {
          manager?: EpubManagerLike;
          _layout?: EpubLayoutLike;
        })
      | null;
    if (!rendition) return;

    if (!this.patchedRenditions.has(rendition) && typeof rendition.reportLocation === 'function') {
      this.patchedRenditions.add(rendition);
      const originalReportLocation = rendition.reportLocation.bind(rendition);
      rendition.reportLocation = () => {
        let operation: PendingNavigationOperation | null = null;
        let userScroll = false;
        if (!this.inResizeExecution && this.suppressUserReportBindingCount === 0) {
          operation =
            this.pendingNavigations.find((item) => !item.aborted && !item.reportQueued) ?? null;
          if (operation) {
            operation.reportQueued = true;
            operation.dispatched = true;
          } else if (this.isScrolledFlow() && this.userScrolledSinceRelocation) {
            userScroll = true;
          }
        }
        const reportId = ++this.nextReportId;
        this.pendingReports.push(
          userScroll ? { id: reportId, operation, userScroll: true } : { id: reportId, operation },
        );
        const result = originalReportLocation();
        void Promise.resolve(result).then(() => {
          const finalize = () => {
            const index = this.pendingReports.findIndex((item) => item.id === reportId);
            if (index !== -1) {
              const [removed] = this.pendingReports.splice(index, 1);
              if (removed?.operation) {
                const navIndex = this.pendingNavigations.indexOf(removed.operation);
                if (navIndex !== -1 && removed.operation.completed) {
                  this.pendingNavigations.splice(navIndex, 1);
                }
                if (!this.hasPendingPageTurn()) {
                  this.flushPendingViewportResize();
                }
              }
            }
          };
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => queueMicrotask(finalize));
          } else {
            queueMicrotask(finalize);
          }
        });
        return result;
      };
    }

    if (rendition._layout) {
      this.patchLayout(rendition._layout);
    }

    const manager = rendition.manager;
    if (!manager || this.patchedManagers.has(manager)) return;
    this.patchedManagers.add(manager);

    if (manager.layout) {
      this.patchLayout(manager.layout);
    }
    if (manager.mapping) {
      this.patchMapping(manager.mapping);
    }

    if (typeof manager.resize === 'function') {
      const originalResize = manager.resize.bind(manager);
      manager.resize = (width?: number, height?: number, epubcfi?: string) => {
        if (
          !this.inResizeExecution &&
          this.activeTargetOperations === 0 &&
          this.hasPendingPageTurn()
        ) {
          const rect = this.viewportTarget?.getBoundingClientRect();
          const rectWidth = Math.floor(rect?.width ?? 0);
          const rectHeight = Math.floor(rect?.height ?? 0);
          if (rectWidth > 0 && rectHeight > 0) {
            this.viewportSize = { width: rectWidth, height: rectHeight };
            this.pendingLayoutSync = true;
          }
          this.pendingManagerResize = {
            width: typeof width === 'number' && width > 0 ? Math.floor(width) : undefined,
            height: typeof height === 'number' && height > 0 ? Math.floor(height) : undefined,
          };
          return;
        }
        originalResize(width, height, epubcfi);
      };
    }

    if (typeof manager.setLayout === 'function') {
      const originalSetLayout = manager.setLayout.bind(manager);
      manager.setLayout = (layout: EpubLayoutLike) => {
        this.patchLayout(layout);
        originalSetLayout(layout);
        this.invalidateVisualIndex();
        if (manager.mapping) this.patchMapping(manager.mapping);
      };
    }

    if (typeof manager.updateAxis === 'function') {
      const originalUpdateAxis = manager.updateAxis.bind(manager);
      manager.updateAxis = (axis: string, forceUpdate?: boolean) => {
        originalUpdateAxis(axis, forceUpdate);
        this.invalidateVisualIndex();
        if (manager.mapping) this.patchMapping(manager.mapping);
      };
    }

    if (typeof manager.updateLayout === 'function') {
      const originalUpdateLayout = manager.updateLayout.bind(manager);
      manager.updateLayout = () => {
        if (manager.layout) this.patchLayout(manager.layout);
        originalUpdateLayout();
        if (manager.layout) this.patchLayout(manager.layout);
        if (manager.mapping) this.patchMapping(manager.mapping);
        this.invalidateTextNodeCache();
        this.recordAppliedLayoutState(manager);
      };
    }

    if (
      typeof manager.currentLocation === 'function' &&
      typeof manager.paginatedLocation === 'function' &&
      typeof manager.scrolledLocation === 'function'
    ) {
      manager.currentLocation = () => {
        if (!this.isLayoutUpToDate(manager)) {
          manager.updateLayout?.();
        }
        if (manager.mapping) this.patchMapping(manager.mapping);
        if (manager.isPaginated && manager.settings?.axis === 'horizontal') {
          manager.location = manager.paginatedLocation!();
        } else {
          manager.location = manager.scrolledLocation!();
        }
        return manager.location;
      };
    }
  }

  private patchLayout(layout: EpubLayoutLike): void {
    if (this.patchedLayouts.has(layout) || typeof layout.format !== 'function') return;
    this.patchedLayouts.add(layout);
    const originalFormat = layout.format.bind(layout);
    layout.format = (contents: Contents, section?: unknown, axis?: string) => {
      if (
        this.themeCss &&
        contents?.document &&
        !contents.document.getElementById(TURNLEAF_STYLE_ID)
      ) {
        this.applyThemeCssToDocument(
          contents.document,
          this.themeCssForDocument(contents.document),
        );
      }
      this.wrapContentsColumns(contents);
      const formatted = originalFormat(contents, section, axis);
      this.invalidateVisualIndex(contents?.document);
      return formatted;
    };
  }

  private wrapContentsColumns(contents: Contents | null | undefined): void {
    if (!contents || this.patchedContents.has(contents)) {
      return;
    }
    this.patchedContents.add(contents);

    const contentsWithEvents = contents as Contents & {
      on?: ((event: string, listener: () => void) => void) | undefined;
      off?: ((event: string, listener: () => void) => void) | undefined;
    } & Record<string, unknown>;
    if (typeof contentsWithEvents.on === 'function') {
      const onContentsLayoutChange = () => {
        this.invalidateVisualIndex(contents.document);
      };
      contentsWithEvents.on('expand', onContentsLayoutChange);
      contentsWithEvents.on('resize', onContentsLayoutChange);
      this.addContentCleanup(contents, () => {
        contentsWithEvents.off?.('expand', onContentsLayoutChange);
        contentsWithEvents.off?.('resize', onContentsLayoutChange);
      });
    }

    const internalLayoutMethods = new Set(['scaler', 'fit', 'size']);
    for (const methodName of [
      'expand',
      'resizeCheck',
      'scaler',
      'fit',
      'size',
      'css',
      'addClass',
      'removeClass',
      'addStylesheet',
      'addStylesheetRules',
    ]) {
      const originalMethod = contentsWithEvents[methodName];
      if (typeof originalMethod === 'function' && !('_isMockFunction' in originalMethod)) {
        const boundMethod = (originalMethod as (...args: unknown[]) => unknown).bind(contents);
        contentsWithEvents[methodName] = (...args: unknown[]) => {
          const result = internalLayoutMethods.has(methodName)
            ? this.runInternalLightSurfaceWrite(contents.document, () => boundMethod(...args))
            : boundMethod(...args);
          this.invalidateVisualIndex(contents.document);
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
            return Promise.resolve(result).finally(() => {
              this.invalidateVisualIndex(contents.document);
            });
          }
          return result;
        };
      }
    }

    for (const accessorName of ['width', 'height', 'contentWidth', 'contentHeight', 'viewport']) {
      const originalAccessor = contentsWithEvents[accessorName];
      if (typeof originalAccessor === 'function' && !('_isMockFunction' in originalAccessor)) {
        const boundAccessor = (originalAccessor as (...args: unknown[]) => unknown).bind(contents);
        contentsWithEvents[accessorName] = (...args: unknown[]) =>
          args.length > 0 && args[0] !== undefined
            ? this.runInternalLightSurfaceWrite(contents.document, () => boundAccessor(...args))
            : boundAccessor(...args);
      }
    }

    if (typeof contents.columns !== 'function') {
      return;
    }
    const originalColumns = contents.columns.bind(contents);
    contents.columns = (
      width: number,
      height: number,
      columnWidth: number,
      gap: number,
      dir: string,
    ) => {
      this.runInternalLightSurfaceWrite(contents.document, () => {
        originalColumns(width, height, columnWidth, gap, dir);
        this.invalidateVisualIndex(contents.document);
        const appearance = this.appearance;
        const content = (contents.content ?? contents.document?.body) as HTMLElement | undefined;
        if (!appearance || !content?.style) return;

        const writingMode =
          typeof (contents as Contents & { writingMode?: () => string }).writingMode === 'function'
            ? contents.writingMode('')
            : '';
        const isVertical = typeof writingMode === 'string' && writingMode.startsWith('vertical');
        if (isVertical) return;

        content.style.setProperty('padding-top', '0.5rem', 'important');
        content.style.setProperty('padding-bottom', `${appearance.bottomMargin}px`, 'important');
      });
    };
  }

  private refreshViewForContents(contents: Contents): void {
    const manager = this.getManager();
    if (!manager?.views?.forEach || !manager.layout?.format) return;
    manager.views.forEach((view) => {
      if (
        view?.contents !== contents ||
        view.displayed === false ||
        this.viewLiveness.get(view as unknown as EpubViewInternal)?.() === false
      ) {
        return;
      }
      const highlightView = view as unknown as EpubHighlightView;
      this.resizingViews.add(highlightView);
      try {
        const axis = view.axis ?? (view as unknown as EpubViewInternal).settings?.axis;
        manager.layout!.format!(contents, view.section, axis);
        view.expand?.();
        this.invalidateVisualIndex(contents.document);
        view.pane?.render?.();
      } finally {
        this.resizingViews.delete(highlightView);
      }
      const highlightState = this.activeViews.get(highlightView);
      if (highlightState && this.isViewAlive(highlightView)) {
        this.syncViewHighlights(highlightView, highlightState, true);
      }
    });
  }

  private patchMapping(mapping: EpubMappingLike): void {
    if (this.patchedMappings.has(mapping)) return;
    this.patchedMappings.add(mapping);

    mapping.splitTextNodeIntoRanges = (node: Node, splitter?: string): Range[] =>
      splitUntrimmedTextNodeIntoRanges(node, splitter);

    mapping.findTextStartRange = (node: Node, start: number, end: number): Range =>
      findTextStartRangeBinary(
        node,
        start,
        end,
        mapping.horizontal !== false,
        mapping.direction ?? 'ltr',
      );

    mapping.findTextEndRange = (node: Node, start: number, end: number): Range =>
      findTextEndRangeBinary(
        node,
        start,
        end,
        mapping.horizontal !== false,
        mapping.direction ?? 'ltr',
      );

    const resolvePageSpan = (start: number, end: number, horizontal: boolean): number => {
      const layout = mapping.layout ?? this.getManager()?.layout;
      const layoutSpan = horizontal
        ? layout?.pageWidth || layout?.columnWidth || layout?.delta || 0
        : layout?.delta || layout?.height || 0;
      if (layoutSpan > 0) return layoutSpan;
      return end > start ? end - start : 0;
    };

    mapping.findStart = (root: Node, start: number, end: number): Range => {
      const doc = root.ownerDocument ?? (root as Document);
      const elementRoot =
        root.nodeType === Node.ELEMENT_NODE ? (root as Element) : (doc.body ?? doc.documentElement);
      if (!elementRoot) {
        const range = doc.createRange();
        range.selectNodeContents(root);
        return range;
      }
      const horizontal = mapping.horizontal !== false;
      const direction = mapping.direction ?? 'ltr';
      const pageRanges = this.resolvePageRanges(
        doc,
        elementRoot,
        start,
        end,
        horizontal,
        direction,
        resolvePageSpan(start, end, horizontal),
        'start',
      );
      if (!pageRanges) {
        const range = doc.createRange();
        range.selectNodeContents(root);
        return range;
      }
      return pageRanges.start;
    };

    mapping.findEnd = (root: Node, start: number, end: number): Range => {
      const doc = root.ownerDocument ?? (root as Document);
      const elementRoot =
        root.nodeType === Node.ELEMENT_NODE ? (root as Element) : (doc.body ?? doc.documentElement);
      if (!elementRoot) {
        const range = doc.createRange();
        range.selectNodeContents(root);
        return range;
      }
      const horizontal = mapping.horizontal !== false;
      const direction = mapping.direction ?? 'ltr';
      const pageRanges = this.resolvePageRanges(
        doc,
        elementRoot,
        start,
        end,
        horizontal,
        direction,
        resolvePageSpan(start, end, horizontal),
        'end',
      );
      if (!pageRanges) {
        const range = doc.createRange();
        range.selectNodeContents(root);
        return range;
      }
      return pageRanges.end;
    };

    mapping.page = (
      contents: Contents,
      cfiBase: string,
      start: number,
      end: number,
    ): EpubCfiPair | undefined => {
      const doc = contents?.document;
      const root = doc?.body;
      if (!doc || !root) return undefined;

      const horizontal = mapping.horizontal !== false;
      const direction = mapping.direction ?? 'ltr';
      const pageRanges = this.resolvePageRanges(
        doc,
        root,
        start,
        end,
        horizontal,
        direction,
        resolvePageSpan(start, end, horizontal),
        'both',
      );
      if (!pageRanges) {
        const startRange = doc.createRange();
        startRange.selectNodeContents(root);
        const endRange = doc.createRange();
        endRange.selectNodeContents(root);
        return mapping.rangePairToCfiPair(cfiBase, { start: startRange, end: endRange });
      }

      return mapping.rangePairToCfiPair(cfiBase, pageRanges);
    };
  }

  private resolvePageRanges(
    doc: Document,
    root: Element,
    start: number,
    end: number,
    horizontal: boolean,
    direction: string,
    pageSpan: number,
    mode: 'start' | 'end' | 'both',
    allowRebuild = true,
  ): { start: Range; end: Range } | null {
    const sectionCache = this.getSectionCacheEntry(doc, root);
    const { nodes } = sectionCache;
    if (nodes.length === 0) return null;

    const probeRange = doc.createRange();
    let index = sectionCache.visualIndex;
    if (
      !index ||
      index.horizontal !== horizontal ||
      index.direction !== direction ||
      index.pageSpan !== pageSpan ||
      !this.isVisualIndexFresh(doc, root, index, probeRange, sectionCache)
    ) {
      index = buildSectionVisualIndex(
        nodes,
        horizontal,
        direction,
        pageSpan,
        captureDocumentLayoutSignature(doc, root, sectionCache),
        probeRange,
      );
      sectionCache.visualIndex = index;
    }

    if (index.entries.length === 0) {
      const firstNode = nodes[0]!;
      const lastNode = nodes[nodes.length - 1]!;
      const startRange =
        mode === 'end'
          ? doc.createRange()
          : findTextStartRangeBinary(firstNode, start, end, horizontal, direction);
      const endRange =
        mode === 'start'
          ? startRange
          : findTextEndRangeBinary(lastNode, start, end, horizontal, direction);
      return { start: startRange, end: endRange };
    }

    const { queryStart, queryEnd } = projectQueryInterval(start, end, horizontal, direction);
    const hasSpan = queryEnd > queryStart;
    const hi = lowerBoundFloat64(index.sortedAxisStarts, (value) =>
      hasSpan ? value >= queryEnd : value > queryEnd,
    );
    const lo = lowerBoundFloat64(index.prefixMaxEnds.subarray(0, hi), (value) =>
      hasSpan ? value > queryStart : value >= queryStart,
    );

    const overlapping: VisualTextNodeEntry[] = [];
    for (let i = lo; i < hi; i += 1) {
      const axisEnd = index.sortedAxisEnds[i]!;
      const axisStart = index.sortedAxisStarts[i]!;
      if (hasSpan ? axisEnd > queryStart || axisStart >= queryStart : axisEnd >= queryStart) {
        overlapping.push(index.sortedEntries[i]!);
      }
    }

    if (allowRebuild && overlapping.length > 0) {
      let staleCandidate = false;
      const stride = overlapping.length > 64 ? Math.ceil(overlapping.length / 32) : 1;
      for (let i = 0; i < overlapping.length; i += stride) {
        const candidate = overlapping[i]!;
        if (
          !rectsApproximatelyEqual(measureTextNodeRect(candidate.node, probeRange), candidate.rect)
        ) {
          staleCandidate = true;
          break;
        }
      }
      if (!staleCandidate && stride > 1) {
        const lastCandidate = overlapping[overlapping.length - 1]!;
        if (
          !rectsApproximatelyEqual(
            measureTextNodeRect(lastCandidate.node, probeRange),
            lastCandidate.rect,
          )
        ) {
          staleCandidate = true;
        }
      }
      if (staleCandidate) {
        sectionCache.visualIndex = null;
        return this.resolvePageRanges(
          doc,
          root,
          start,
          end,
          horizontal,
          direction,
          pageSpan,
          mode,
          false,
        );
      }
    }

    if (overlapping.length > 0 && index.isDomMonotone) {
      let minDomEntry = overlapping[0]!;
      let maxDomEntry = overlapping[0]!;
      for (let i = 1; i < overlapping.length; i += 1) {
        const entry = overlapping[i]!;
        if (entry.domIndex < minDomEntry.domIndex) minDomEntry = entry;
        if (entry.domIndex > maxDomEntry.domIndex) maxDomEntry = entry;
      }
      let startRange =
        mode === 'end'
          ? doc.createRange()
          : findTextStartRangeBinary(minDomEntry.node, start, end, horizontal, direction);
      const endRange =
        mode === 'start'
          ? startRange
          : findTextEndRangeBinary(maxDomEntry.node, start, end, horizontal, direction);
      if (mode !== 'end' && horizontal && direction === 'ltr' && hasSpan) {
        // A multi-column text node's bounding box can overlap the viewport even
        // when its first candidate word belongs to an earlier column.
        const onPage = (range: Range) => {
          const { left, right } = range.getBoundingClientRect();
          return right > queryStart && left < queryEnd;
        };
        if (!onPage(startRange)) {
          for (const entry of [...overlapping].sort((a, b) => a.domIndex - b.domIndex)) {
            const visibleWord = splitUntrimmedTextNodeIntoRanges(entry.node).find(onPage);
            if (visibleWord) {
              startRange = visibleWord;
              break;
            }
          }
        }
      }
      return { start: startRange, end: mode === 'start' ? startRange : endRange };
    }

    if (overlapping.length > 0) {
      const visualRanges = this.resolveOverlappingVisualRanges(
        overlapping,
        queryStart,
        queryEnd,
        horizontal,
        direction,
        mode,
      );
      if (visualRanges) return visualRanges;
    }

    const fallbackStartEntry =
      hi < index.sortedEntries.length
        ? index.sortedEntries[hi]!
        : this.findMaxAxisEndEntry(index.sortedEntries, index.sortedEntries.length);
    const fallbackEndEntry =
      hi > 0 ? this.findMaxAxisEndEntry(index.sortedEntries, hi) : index.sortedEntries[0]!;
    const startRange =
      mode === 'end'
        ? doc.createRange()
        : findTextStartRangeBinary(fallbackStartEntry.node, start, end, horizontal, direction);
    const endRange =
      mode === 'start'
        ? startRange
        : findTextEndRangeBinary(fallbackEndEntry.node, start, end, horizontal, direction);
    return { start: startRange, end: endRange };
  }

  private collectOverlappingEntryWords(
    entry: VisualTextNodeEntry,
    queryStart: number,
    queryEnd: number,
    horizontal: boolean,
    direction: string,
  ): VisualWordCandidate[] {
    const hasSpan = queryEnd > queryStart;
    const wordRanges = splitUntrimmedTextNodeIntoRanges(entry.node);
    let loWord = 0;
    let hiWord = wordRanges.length;

    if (hasSpan && wordRanges.length > 32) {
      let sawZeroRect = false;
      const lower = lowerBoundRanges(wordRanges, (rect) => {
        if (isZeroRect(rect)) {
          sawZeroRect = true;
          return true;
        }
        return projectAxisInterval(rect, horizontal, direction).axisEnd > queryStart;
      });
      if (!sawZeroRect) {
        const upper = lowerBoundRanges(wordRanges, (rect) => {
          if (isZeroRect(rect)) {
            sawZeroRect = true;
            return false;
          }
          return projectAxisInterval(rect, horizontal, direction).axisStart >= queryEnd;
        });
        if (!sawZeroRect && lower <= upper) {
          loWord = lower;
          hiWord = upper;
        }
      }
    }

    const candidates: VisualWordCandidate[] = [];
    for (let wordIndex = loWord; wordIndex < hiWord; wordIndex += 1) {
      const range = wordRanges[wordIndex]!;
      const rect = range.getBoundingClientRect();
      if (isZeroRect(rect)) continue;
      const { axisStart, axisEnd } = projectAxisInterval(rect, horizontal, direction);
      const overlapsPage = hasSpan
        ? axisStart < queryEnd && axisEnd > queryStart
        : axisStart <= queryEnd && axisEnd >= queryStart;
      if (!overlapsPage) continue;
      candidates.push({
        range,
        rect,
        axisStart,
        axisEnd,
        domIndex: entry.domIndex,
        wordIndex,
      });
    }
    return candidates;
  }

  private resolveOverlappingVisualRanges(
    overlapping: VisualTextNodeEntry[],
    queryStart: number,
    queryEnd: number,
    horizontal: boolean,
    direction: string,
    mode: 'start' | 'end' | 'both',
  ): { start: Range; end: Range } | null {
    const cachedWords = new Map<VisualTextNodeEntry, VisualWordCandidate[]>();
    const getWords = (entry: VisualTextNodeEntry): VisualWordCandidate[] => {
      const existing = cachedWords.get(entry);
      if (existing) return existing;
      const computed = this.collectOverlappingEntryWords(
        entry,
        queryStart,
        queryEnd,
        horizontal,
        direction,
      );
      cachedWords.set(entry, computed);
      return computed;
    };

    let bestStrictStart: VisualWordCandidate | null = null;
    let bestStraddleStart: VisualWordCandidate | null = null;
    let bestEnd: VisualWordCandidate | null = null;

    if (mode !== 'end') {
      const startOrder =
        overlapping.length > 1
          ? [...overlapping].sort((a, b) =>
              horizontal
                ? a.rect.top - b.rect.top || a.axisStart - b.axisStart || a.domIndex - b.domIndex
                : a.axisStart - b.axisStart || a.domIndex - b.domIndex,
            )
          : overlapping;

      for (const entry of startOrder) {
        if (
          bestStrictStart &&
          (horizontal
            ? entry.rect.top > bestStrictStart.rect.bottom + 2
            : entry.axisStart > bestStrictStart.axisStart + 2)
        ) {
          break;
        }
        for (const candidate of getWords(entry)) {
          if (candidate.axisStart >= queryStart) {
            if (
              !bestStrictStart ||
              compareVisualWordStart(candidate, bestStrictStart, horizontal, direction) < 0
            ) {
              bestStrictStart = candidate;
            }
          } else if (
            !bestStraddleStart ||
            compareVisualWordStart(candidate, bestStraddleStart, horizontal, direction) < 0
          ) {
            bestStraddleStart = candidate;
          }
        }
      }
    }

    if (mode !== 'start') {
      const endOrder =
        overlapping.length > 1
          ? [...overlapping].sort((a, b) =>
              horizontal
                ? b.rect.bottom - a.rect.bottom || b.axisEnd - a.axisEnd || b.domIndex - a.domIndex
                : b.axisEnd - a.axisEnd || b.domIndex - a.domIndex,
            )
          : overlapping;

      for (const entry of endOrder) {
        if (
          bestEnd &&
          (horizontal
            ? entry.rect.bottom < bestEnd.rect.top - 2
            : entry.axisEnd < bestEnd.axisEnd - 2)
        ) {
          break;
        }
        for (const candidate of getWords(entry)) {
          if (!bestEnd || compareVisualWordEnd(candidate, bestEnd, horizontal, direction) > 0) {
            bestEnd = candidate;
          }
        }
      }
    }

    const chosenStart = bestStrictStart ?? bestStraddleStart;
    if (mode === 'start') {
      return chosenStart ? { start: chosenStart.range, end: chosenStart.range } : null;
    }
    if (mode === 'end') {
      return bestEnd ? { start: bestEnd.range, end: bestEnd.range } : null;
    }
    if (!chosenStart || !bestEnd) return null;
    return {
      start: chosenStart.range,
      end: chosenStart.range === bestEnd.range ? bestEnd.range.cloneRange() : bestEnd.range,
    };
  }

  private findMaxAxisEndEntry(entries: VisualTextNodeEntry[], limit: number): VisualTextNodeEntry {
    let best = entries[0]!;
    for (let i = 1; i < limit; i += 1) {
      const candidate = entries[i]!;
      if (
        candidate.axisEnd > best.axisEnd ||
        (candidate.axisEnd === best.axisEnd && candidate.domIndex > best.domIndex)
      ) {
        best = candidate;
      }
    }
    return best;
  }

  private getSectionStyleRuleFlags(
    doc: Document,
    sectionCache: CachedSectionTextNodes,
  ): SectionStyleRuleFlags {
    const sheetStateHash = computeStyleSheetsMetaHash(doc);
    const existing = sectionCache.styleRuleFlags;
    if (
      existing &&
      existing.styleRevision === sectionCache.styleRevision &&
      existing.sheetStateHash === sheetStateHash
    ) {
      return existing;
    }
    const computed = computeDocumentStyleRuleFlags(doc);
    const nextFlags: SectionStyleRuleFlags = {
      styleRevision: sectionCache.styleRevision,
      sheetStateHash,
      hasTabIndexLayoutRules: computed.hasTabIndexLayoutRules,
      hasFocusLayoutRules: computed.hasFocusLayoutRules,
    };
    sectionCache.styleRuleFlags = nextFlags;
    return nextFlags;
  }

  private documentHasTabIndexLayoutRules(
    doc: Document,
    sectionCache: CachedSectionTextNodes,
  ): boolean {
    return this.getSectionStyleRuleFlags(doc, sectionCache).hasTabIndexLayoutRules;
  }

  private documentHasFocusLayoutRules(
    doc: Document,
    sectionCache: CachedSectionTextNodes,
  ): boolean {
    return this.getSectionStyleRuleFlags(doc, sectionCache).hasFocusLayoutRules;
  }

  private doesFocusShiftVisualIndexGeometry(
    doc: Document,
    sectionCache: CachedSectionTextNodes,
    index: SectionVisualIndex,
    event: Event,
  ): boolean {
    const probeRange = doc.createRange();
    if (!this.isVisualIndexFresh(doc, sectionCache.root, index, probeRange, sectionCache)) {
      return true;
    }
    if (index.entries.length === 0) return false;

    const focusEvent = event as FocusEvent;
    for (const candidate of [focusEvent.target, focusEvent.relatedTarget]) {
      if (!candidate || typeof (candidate as Node).nodeType !== 'number') continue;
      const targetNode = candidate as Node;
      if (!sectionCache.root.contains(targetNode)) continue;
      let low = 0;
      let high = index.entries.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        const midNode = index.entries[mid]!.node;
        if (midNode === targetNode || targetNode.contains(midNode)) {
          high = mid;
        } else if (
          (midNode.compareDocumentPosition(targetNode) & Node.DOCUMENT_POSITION_FOLLOWING) !==
          0
        ) {
          low = mid + 1;
        } else {
          high = mid;
        }
      }
      for (const neighborIdx of [low - 1, low]) {
        if (neighborIdx < 0 || neighborIdx >= index.entries.length) continue;
        const neighbor = index.entries[neighborIdx]!;
        if (
          !rectsApproximatelyEqual(measureTextNodeRect(neighbor.node, probeRange), neighbor.rect)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  private isVisualIndexFresh(
    doc: Document,
    root: Element,
    index: SectionVisualIndex,
    probeRange: Range,
    sectionCache: CachedSectionTextNodes,
  ): boolean {
    if (hasRunningDocumentAnimations(doc)) return false;
    if (index.layoutSignature !== captureDocumentLayoutSignature(doc, root, sectionCache)) {
      return false;
    }
    const count = index.entries.length;
    if (count === 0) return true;
    const sampleIndices =
      count <= 5
        ? Array.from({ length: count }, (_, idx) => idx)
        : [0, count >>> 2, count >>> 1, (count * 3) >>> 2, count - 1];
    let prevIdx = -1;
    for (const sampleIdx of sampleIndices) {
      if (sampleIdx === prevIdx) continue;
      prevIdx = sampleIdx;
      const sample = index.entries[sampleIdx]!;
      if (!rectsApproximatelyEqual(measureTextNodeRect(sample.node, probeRange), sample.rect)) {
        return false;
      }
    }
    return true;
  }

  private attachSectionLayoutObservers(doc: Document, entry: CachedSectionTextNodes): void {
    const cleanups: Array<() => void> = [];
    const invalidateIndex = () => {
      entry.visualIndex = null;
    };

    const instrumentedSheets = new WeakSet<CSSStyleSheet>();
    const sheetCleanups: Array<() => void> = [];
    const bumpStyleSheetMutation = () => {
      entry.styleRevision += 1;
      entry.styleRuleFlags = null;
      entry.visualIndex = null;
    };
    const instrumentStyleSheets = () => {
      const sheets = doc.styleSheets;
      if (!sheets) return;
      for (let i = 0; i < sheets.length; i += 1) {
        const sheet = sheets[i];
        if (!sheet || instrumentedSheets.has(sheet)) continue;
        instrumentedSheets.add(sheet);
        for (const methodName of [
          'insertRule',
          'deleteRule',
          'replaceSync',
          'replace',
          'addRule',
          'removeRule',
        ] as const) {
          const target = sheet as unknown as Record<string, unknown>;
          const fn = target[methodName];
          if (typeof fn !== 'function') continue;
          const hadOwn = Object.prototype.hasOwnProperty.call(sheet, methodName);
          const ownDescriptor = hadOwn
            ? Object.getOwnPropertyDescriptor(sheet, methodName)
            : undefined;
          try {
            Object.defineProperty(sheet, methodName, {
              configurable: true,
              writable: true,
              value(this: unknown, ...args: unknown[]) {
                const result = (fn as (...callArgs: unknown[]) => unknown).apply(this, args);
                bumpStyleSheetMutation();
                if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
                  void Promise.resolve(result).then(bumpStyleSheetMutation, () => {});
                }
                return result;
              },
            });
            sheetCleanups.push(() => {
              try {
                if (hadOwn && ownDescriptor) {
                  Object.defineProperty(sheet, methodName, ownDescriptor);
                } else {
                  delete (sheet as unknown as Record<string, unknown>)[methodName];
                }
              } catch {
                // Ignore non-configurable sheet cleanup errors.
              }
            });
          } catch {
            // Ignore environments with non-configurable CSSStyleSheet methods.
          }
        }
      }
    };
    instrumentStyleSheets();
    cleanups.push(() => {
      for (let i = sheetCleanups.length - 1; i >= 0; i -= 1) {
        sheetCleanups[i]!();
      }
    });

    const observeTarget = doc.documentElement ?? entry.root;
    if (typeof MutationObserver === 'function' && observeTarget) {
      const handleRecords = (records: MutationRecord[]) => {
        let shouldInvalidateIndex = false;
        let shouldRebuildNodes = false;
        let shouldBumpStyle = false;
        let shouldBumpImage = false;
        let shouldReinstrumentSheets = false;
        for (const record of records) {
          if (record.type === 'attributes') {
            const attr = record.attributeName?.toLowerCase() ?? '';
            if (
              attr === SAVED_TABINDEX_ATTR ||
              attr === ILLUSTRATION_CONTROL_ATTR ||
              attr === ILLUSTRATION_FALLBACK_LABEL_ATTR ||
              attr === SAVED_FOCUSABLE_ATTR
            ) {
              continue;
            }
            if (attr === 'tabindex' && !this.documentHasTabIndexLayoutRules(doc, entry)) {
              continue;
            }
            if (
              (attr === 'tabindex' ||
                attr === 'role' ||
                attr === 'aria-haspopup' ||
                attr === 'aria-label' ||
                attr === 'focusable') &&
              this.syncingColumnLinksDepth > 0 &&
              (attr !== 'tabindex' || !documentStylesMentionTabIndex(doc))
            ) {
              continue;
            }
            const targetTag = (record.target as Element).localName?.toLowerCase() ?? '';
            if (attr === 'style' || STYLE_MUTATION_TAGS.has(targetTag)) {
              shouldBumpStyle = true;
              if (STYLE_MUTATION_TAGS.has(targetTag)) {
                shouldReinstrumentSheets = true;
              }
            }
            if (MEDIA_MUTATION_TAGS.has(targetTag)) {
              shouldBumpImage = true;
            }
            shouldInvalidateIndex = true;
            if (attr === 'hidden') {
              shouldRebuildNodes = true;
            }
          } else if (record.type === 'characterData') {
            shouldInvalidateIndex = true;
            const parentTag = record.target.parentElement?.localName.toLowerCase() ?? '';
            if (parentTag === 'style') {
              shouldBumpStyle = true;
            } else {
              shouldRebuildNodes = true;
            }
          } else {
            shouldInvalidateIndex = true;
            shouldRebuildNodes = true;
            const targetTag = (record.target as Element).localName?.toLowerCase() ?? '';
            if (
              targetTag === 'style' ||
              nodeListTouchesTags(record.addedNodes, STYLE_MUTATION_TAGS) ||
              nodeListTouchesTags(record.removedNodes, STYLE_MUTATION_TAGS)
            ) {
              shouldBumpStyle = true;
              shouldReinstrumentSheets = true;
            }
            if (
              MEDIA_MUTATION_TAGS.has(targetTag) ||
              nodeListTouchesTags(record.addedNodes, MEDIA_MUTATION_TAGS) ||
              nodeListTouchesTags(record.removedNodes, MEDIA_MUTATION_TAGS)
            ) {
              shouldBumpImage = true;
            }
          }
        }
        if (shouldReinstrumentSheets) {
          instrumentStyleSheets();
        }
        if (shouldBumpStyle) {
          entry.styleRevision += 1;
          entry.styleRuleFlags = null;
        }
        if (shouldBumpImage) {
          entry.imageRevision += 1;
        }
        if (shouldRebuildNodes) {
          entry.nodesDirty = true;
          this.clearActiveChapterSearch();
        }
        if (shouldInvalidateIndex) {
          entry.visualIndex = null;
        }
      };
      const mutationObserver = new MutationObserver(handleRecords);
      mutationObserver.observe(observeTarget, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      });
      entry.drainMutations = () => {
        const pending = mutationObserver.takeRecords();
        if (pending.length > 0) {
          handleRecords(pending);
        }
      };
      cleanups.push(() => {
        mutationObserver.disconnect();
        entry.drainMutations = null;
      });
    }

    if (typeof ResizeObserver === 'function') {
      const observedSizes = new WeakMap<Element, { width: number; height: number }>();
      const recordElementSize = (el: Element): { width: number; height: number } => {
        const htmlEl = el as HTMLElement;
        return {
          width: Math.round(htmlEl.scrollWidth || htmlEl.clientWidth || 0),
          height: Math.round(htmlEl.scrollHeight || htmlEl.clientHeight || 0),
        };
      };
      const resizeObserver = new ResizeObserver((entries) => {
        for (const resizeEntry of entries) {
          const target = resizeEntry.target;
          const nextSize = recordElementSize(target);
          const prevSize = observedSizes.get(target);
          observedSizes.set(target, nextSize);
          if (
            !prevSize ||
            prevSize.width !== nextSize.width ||
            prevSize.height !== nextSize.height
          ) {
            entry.visualIndex = null;
          }
        }
      });
      const targets =
        doc.documentElement && doc.documentElement !== entry.root
          ? [doc.documentElement, entry.root]
          : [entry.root];
      for (const target of targets) {
        observedSizes.set(target, recordElementSize(target));
        resizeObserver.observe(target);
      }
      cleanups.push(() => resizeObserver.disconnect());
    }

    if (typeof doc.addEventListener === 'function') {
      const resourceEvents = ['load', 'error'] as const;
      const handleResourceEvent = (event: Event) => {
        const tag = (event.target as Element | null)?.localName?.toLowerCase() ?? '';
        if (STYLE_MUTATION_TAGS.has(tag)) {
          instrumentStyleSheets();
          entry.styleRevision += 1;
          entry.styleRuleFlags = null;
        } else {
          entry.imageRevision += 1;
        }
        entry.visualIndex = null;
      };
      const focusEvents = ['focusin', 'focusout'] as const;
      const handleFocusEvent = (event: Event) => {
        entry.drainMutations?.();
        const currentIndex = entry.visualIndex;
        if (!currentIndex) return;
        if (this.documentHasFocusLayoutRules(doc, entry)) {
          entry.visualIndex = null;
          return;
        }
        if (this.doesFocusShiftVisualIndexGeometry(doc, entry, currentIndex, event)) {
          entry.visualIndex = null;
        }
      };
      const docEvents = [
        'toggle',
        'transitionrun',
        'transitionstart',
        'transitionend',
        'transitioncancel',
        'animationstart',
        'animationiteration',
        'animationend',
        'animationcancel',
      ];
      for (const eventName of resourceEvents) {
        doc.addEventListener(eventName, handleResourceEvent, true);
      }
      for (const eventName of focusEvents) {
        doc.addEventListener(eventName, handleFocusEvent, true);
      }
      for (const eventName of docEvents) {
        doc.addEventListener(eventName, invalidateIndex, true);
      }
      cleanups.push(() => {
        for (const eventName of resourceEvents) {
          doc.removeEventListener(eventName, handleResourceEvent, true);
        }
        for (const eventName of focusEvents) {
          doc.removeEventListener(eventName, handleFocusEvent, true);
        }
        for (const eventName of docEvents) {
          doc.removeEventListener(eventName, invalidateIndex, true);
        }
      });
    }

    const win = doc.defaultView;
    if (win && typeof win.addEventListener === 'function') {
      const winEvents = ['resize', 'hashchange', 'popstate', 'orientationchange'];
      for (const eventName of winEvents) {
        win.addEventListener(eventName, invalidateIndex);
      }
      win.visualViewport?.addEventListener?.('resize', invalidateIndex);
      cleanups.push(() => {
        for (const eventName of winEvents) {
          win.removeEventListener(eventName, invalidateIndex);
        }
        win.visualViewport?.removeEventListener?.('resize', invalidateIndex);
      });
    }

    const fonts = (
      doc as Document & {
        fonts?: {
          addEventListener?: (type: string, listener: () => void) => void;
          removeEventListener?: (type: string, listener: () => void) => void;
        };
      }
    ).fonts;
    if (fonts && typeof fonts.addEventListener === 'function') {
      fonts.addEventListener('loadingdone', invalidateIndex);
      fonts.addEventListener('loadingerror', invalidateIndex);
      cleanups.push(() => {
        fonts.removeEventListener?.('loadingdone', invalidateIndex);
        fonts.removeEventListener?.('loadingerror', invalidateIndex);
      });
    }

    entry.cleanup = () => {
      for (const fn of cleanups) {
        fn();
      }
    };
  }

  private getSectionCacheEntry(doc: Document, root: Element): CachedSectionTextNodes {
    const cached = this.sectionTextNodeCache.get(doc);
    if (cached && cached.root === root) {
      cached.drainMutations?.();
      const connected =
        !cached.nodesDirty &&
        (cached.nodes.length === 0
          ? (root.textContent?.trim().length ?? 0) === 0
          : root.contains(cached.nodes[0]!) &&
            root.contains(cached.nodes[cached.nodes.length - 1]!));
      if (connected) {
        return cached;
      }
      cached.nodes = collectEligibleSectionTextNodes(doc, root);
      cached.nodesDirty = false;
      cached.visualIndex = null;
      return cached;
    }

    cached?.cleanup?.();
    const entry: CachedSectionTextNodes = {
      root,
      nodes: collectEligibleSectionTextNodes(doc, root),
      nodesDirty: false,
      styleRevision: 0,
      imageRevision: 0,
      styleRuleFlags: null,
      visualIndex: null,
      drainMutations: null,
      cleanup: null,
    };
    this.attachSectionLayoutObservers(doc, entry);
    this.sectionTextNodeCache.set(doc, entry);
    return entry;
  }

  private invalidateVisualIndex(doc?: Document | null): void {
    if (doc) {
      const entry = this.sectionTextNodeCache.get(doc);
      if (entry) entry.visualIndex = null;
      return;
    }
    for (const entry of this.sectionTextNodeCache.values()) {
      entry.visualIndex = null;
    }
  }

  private invalidateTextNodeCache(doc?: Document | null): void {
    if (doc) {
      const existing = this.sectionTextNodeCache.get(doc);
      existing?.cleanup?.();
      this.sectionTextNodeCache.delete(doc);
      return;
    }
    for (const existing of this.sectionTextNodeCache.values()) {
      existing.cleanup?.();
    }
    this.sectionTextNodeCache.clear();
  }

  private resolvePassedAnchors(location: Location, matchedHref: string): string[] | undefined {
    const anchorsBySection = this.getTocAnchorsBySection();
    if (anchorsBySection.size === 0) return undefined;
    const sectionKey = canonicalSectionHref(matchedHref);
    const sectionAnchors = sectionKey ? (anchorsBySection.get(sectionKey) ?? []) : [];
    const fragmentOnlyAnchors = anchorsBySection.get('') ?? [];
    const candidateIds =
      fragmentOnlyAnchors.length > 0
        ? [...new Set([...sectionAnchors, ...fragmentOnlyAnchors])]
        : sectionAnchors;
    if (candidateIds.length === 0) return undefined;

    const contentsList = this.getActiveContents();
    const startIndex = location.start?.index;
    const contents =
      contentsList.find((item) => item.document && item.sectionIndex === startIndex) ??
      contentsList.find((item) => item.document && item.sectionIndex === undefined);
    const startCfi = location.start?.cfi ?? '';
    const endCfi = location.end?.index === startIndex ? (location.end?.cfi ?? '') : '';
    const startRange = this.resolveSingleCfiRange(startCfi, contents);
    const endRange =
      endCfi && endCfi !== startCfi ? this.resolveSingleCfiRange(endCfi, contents) : null;
    const doc =
      contents?.document ??
      startRange?.startContainer?.ownerDocument ??
      endRange?.startContainer?.ownerDocument ??
      null;

    const resolvedAnchors: Array<{ id: string; element: Element }> = [];
    if (doc) {
      for (const id of candidateIds) {
        const element = findDocumentAnchor(doc, id);
        if (element) resolvedAnchors.push({ id, element });
      }
    }

    const passed: string[] = [];
    const metrics = contents ? this.getViewportMetrics(contents) : null;
    let hasStartAnchorOnPage = false;
    if (startRange && resolvedAnchors.length > 0) {
      for (const { id, element } of resolvedAnchors) {
        if (
          isElementAtOrBeforePoint(element, startRange.startContainer, startRange.startOffset, true)
        ) {
          passed.push(id);
          if (contents && metrics !== null && this.getElementRects(element).length > 0) {
            if (this.isElementVisibleInViewport(element, contents, metrics)) {
              hasStartAnchorOnPage = true;
            }
          } else if (
            element === startRange.startContainer ||
            element.contains(startRange.startContainer) ||
            (startRange.startContainer.nodeType === Node.ELEMENT_NODE &&
              startRange.startContainer.childNodes[startRange.startOffset] === element)
          ) {
            hasStartAnchorOnPage = true;
          }
        }
      }
    }

    if (!hasStartAnchorOnPage && endRange && resolvedAnchors.length > 0) {
      for (const { id, element } of resolvedAnchors) {
        if (passed.includes(id)) continue;
        if (
          !isElementAtOrBeforePoint(
            element,
            endRange.endContainer,
            endRange.endOffset,
            endRange.collapsed,
          )
        ) {
          continue;
        }
        if (
          contents &&
          metrics !== null &&
          this.getElementRects(element).length > 0 &&
          !this.isElementVisibleInViewport(element, contents, metrics)
        ) {
          continue;
        }
        passed.push(id);
      }
    }

    if (passed.length === 0) {
      const candidateSet = new Set(candidateIds);
      const stepIds = [...extractCfiStepIds(startCfi), ...extractCfiStepIds(endCfi)];
      if (doc && resolvedAnchors.length > 0) {
        for (const stepId of stepIds) {
          const stepElement = findDocumentAnchor(doc, stepId);
          if (!stepElement) continue;
          for (const { id, element } of resolvedAnchors) {
            if (!passed.includes(id) && isElementAtOrBeforePoint(element, stepElement, 0, true)) {
              passed.push(id);
            }
          }
          if (passed.length > 0) break;
        }
      }
      if (passed.length === 0) {
        for (const stepId of stepIds) {
          if (candidateSet.has(stepId) && !passed.includes(stepId)) {
            passed.push(stepId);
          }
        }
      }
    }

    if (passed.length > 0) return passed;
    if (resolvedAnchors.length > 0 && (startRange !== null || endRange !== null)) {
      return [];
    }
    return undefined;
  }

  private getTocAnchorsBySection(): Map<string, string[]> {
    const source = this.book.navigation?.toc;
    if (this.tocAnchorsCache?.source === source) return this.tocAnchorsCache.bySection;
    const bySection = new Map<string, string[]>();
    if (source && source.length > 0) {
      const indexed = indexToc(this.tableOfContents());
      for (const item of indexed.items) {
        if (!item.fragmentId) continue;
        const existing = bySection.get(item.sectionHref);
        if (existing) {
          if (!existing.includes(item.fragmentId)) existing.push(item.fragmentId);
        } else {
          bySection.set(item.sectionHref, [item.fragmentId]);
        }
      }
    }
    this.tocAnchorsCache = { source, bySection };
    return bySection;
  }

  private resolveEffectiveLanguage(doc?: Document | null): string {
    const docLanguage = doc
      ? ((doc.documentElement ? readDirectElementLanguage(doc.documentElement) : null) ??
        (doc.body ? readDirectElementLanguage(doc.body) : null))
      : null;
    return (
      docLanguage ??
      resolveBookPrimaryLanguage(this.book as unknown as EpubBookLike) ??
      getResolvedLocale()
    );
  }

  private themeCssForDocument(
    doc: Document | null | undefined,
    fallbackCss = this.themeCss,
  ): string {
    if (!doc || !fallbackCss) return fallbackCss;
    const docAxis: ReaderAxis = isVerticalWritingMode(syncDocumentWritingMode(doc))
      ? 'vertical'
      : 'horizontal';
    const expectedTouchAction =
      docAxis === 'vertical' ? 'touch-action: pan-x;' : 'touch-action: pan-y;';
    const appearance = this.appearance ?? defaultAppearance;
    const docLanguage = this.resolveEffectiveLanguage(doc);
    const expectedFamily = getReaderFontStack(appearance.fontFamily, docLanguage);
    const matchesFontStack = expectedFamily
      ? fallbackCss.includes(`font-family: ${expectedFamily} !important;`)
      : !fallbackCss.includes('font-family:');
    if (fallbackCss.includes(expectedTouchAction) && matchesFontStack) return fallbackCss;
    return this.buildThemeCss(
      appearance,
      this.resolvePalette(appearance.mode),
      docAxis,
      docLanguage,
    );
  }

  private buildThemeCss(
    value: Appearance,
    palette: ResolvedReaderPalette,
    axis: ReaderAxis = this.appliedStageAxis,
    language: string = this.resolveEffectiveLanguage(null),
  ): string {
    const family = getReaderFontStack(value.fontFamily, language);
    const hyphens = value.hyphenation ? 'auto' : 'none';
    const isScrolled = value.flow === 'scrolled';
    const touchAction = isScrolled ? 'pan-y' : axis === 'vertical' ? 'pan-x' : 'pan-y';
    const bodyPaddingRules = isScrolled
      ? `padding-top: 1rem !important; padding-bottom: ${Math.max(24, value.bottomMargin)}px !important; padding-left: ${value.margin}px !important; padding-right: ${value.margin}px !important;`
      : `padding-top: 0.5rem !important; padding-bottom: ${value.bottomMargin}px !important;`;
    const shouldResetDescendantColors = value.mode === 'dark' || !value.publisherStyles;
    const darkCalloutTint =
      value.mode === 'dark' && value.publisherStyles ? palette.calloutTint : null;
    const bodyFontRule =
      value.publisherStyles || !family ? '' : ` font-family: ${family} !important;`;
    const paragraphFontRule = family ? 'font-family: inherit !important; ' : '';
    const bodyTextAlign = value.publisherStyles ? value.alignment : `${value.alignment} !important`;
    const indentDeclaration =
      value.textIndent > 0 ? ` text-indent: ${value.textIndent}em !important;` : '';
    const paragraphRule = value.publisherStyles
      ? `${PUBLISHER_PROSE_OVERRIDE_SELECTOR} { line-height: ${value.lineHeight} !important; letter-spacing: ${value.letterSpacing}em !important; word-spacing: ${value.wordSpacing}em !important; margin-block-end: ${value.paragraphSpacing}em !important; text-align: ${value.alignment} !important; hyphens: ${hyphens} !important;${indentDeclaration} }`
      : `p { ${paragraphFontRule}margin-block-end: ${value.paragraphSpacing}em !important; text-align: ${value.alignment} !important; hyphens: ${hyphens} !important;${indentDeclaration} }`;
    const linkStyles = `color: ${palette.link} !important; text-decoration: underline !important; text-decoration-line: underline !important;`;
    const linkSubtreeRule = `a[href], a[href] *, ${EXTERNAL_LINK_SELECTOR}, ${EXTERNAL_LINK_SELECTOR} * { color: ${palette.link} !important; background-color: transparent !important; background-image: none !important; }`;
    const proseFontOverrideSelector = value.publisherStyles
      ? PUBLISHER_PROSE_FONT_OVERRIDE_SELECTOR
      : UNSTYLED_PROSE_FONT_OVERRIDE_SELECTOR;
    const rules = [
      `html { background: transparent !important; background-color: transparent !important; color-scheme: ${this.colorSchemeFor(value.mode)}; box-sizing: border-box; touch-action: ${touchAction}; }`,
      ...(family ? [`${proseFontOverrideSelector} { font-family: ${family} !important; }`] : []),
      `body { color: ${palette.text} !important; background: transparent !important; background-color: transparent !important;${bodyFontRule} font-size: ${value.fontSize}px !important; line-height: ${value.lineHeight} !important; letter-spacing: ${value.letterSpacing}em; word-spacing: ${value.wordSpacing}em; text-align: ${bodyTextAlign}; ${bodyPaddingRules} box-sizing: border-box; touch-action: ${touchAction}; }`,
      paragraphRule,
    ];
    if (shouldResetDescendantColors) {
      rules.push(
        `${DESCENDANT_COLOR_RESET_SELECTOR} { color: ${palette.text} !important; background-color: transparent !important; background-image: none !important; }`,
      );
    }
    if (darkCalloutTint) {
      rules.push(
        `blockquote, aside, pre, th { background-color: ${darkCalloutTint} !important; background-image: none !important; }`,
      );
    }
    if (value.mode === 'dark') {
      rules.push(
        `table, thead, tbody, tfoot, tr, th, td, hr, blockquote, pre { border-color: ${palette.border} !important; column-rule-color: ${palette.border} !important; }`,
        `svg:not(svg *):not(a[href] *) { color: ${palette.text} !important; }`,
        ':where(svg text:not([fill])) { fill: currentColor; }',
      );
    }
    const darkImgPlate =
      value.mode === 'dark'
        ? ` background-color: ${resolveLightDiagramPlateHex(this.resolvePalette('light'))};`
        : '';
    rules.push(
      'img, svg, video, canvas, figure, table, pre, blockquote { max-width: 100% !important; box-sizing: border-box !important; }',
      'img, svg, video, canvas, figure { max-height: 100% !important; object-fit: contain; }',
      'pre { white-space: pre-wrap !important; overflow-wrap: anywhere !important; }',
      'pre code { white-space: inherit !important; }',
      'table { display: block !important; overflow-x: auto !important; -webkit-overflow-scrolling: touch; touch-action: pan-x pan-y; }',
      `img { width: auto; height: auto !important;${darkImgPlate} }`,
      '[data-turnleaf-illustration] { cursor: zoom-in; }',
      'svg[viewBox] { height: auto !important; }',
      'a[href] img, a[href] svg { cursor: pointer; }',
      `a[href], ${EXTERNAL_LINK_SELECTOR} { ${linkStyles} text-underline-offset: 0.15em; }`,
      linkSubtreeRule,
      `a[href]:link, a[href]:visited, a[href]:hover, a[href]:active { ${linkStyles} }`,
      `a:not([href]):not([${EXTERNAL_LINK_ATTR}]) { color: inherit !important; text-decoration: none !important; text-decoration-line: none !important; }`,
      `a[href]:focus-visible, area[href]:focus-visible, [tabindex]:not(body):focus-visible { outline: 3px solid ${palette.focusOuter} !important; outline-offset: 2px !important; box-shadow: 0 0 0 2px ${palette.focusInner} !important; border-radius: 2px; }`,
      `::selection { background: ${palette.selection} !important; }`,
    );
    return rules.join('\n');
  }

  private syncThemeCss(
    css: string,
    publisherStyles = this.appearance?.publisherStyles !== false,
    expandContents = false,
  ): void {
    const documents = new Set<Document>();
    const expanded = new Set<object>();
    const activeMode = this.appearance?.mode ?? 'light';
    const shouldNormalizeLightSurfaces =
      this.colorSchemeFor(activeMode) === 'light' && publisherStyles;
    const lightPalette = shouldNormalizeLightSurfaces
      ? this.resolvePalette(activeMode)
      : activeMode === 'dark'
        ? this.resolvePalette('light')
        : null;
    const darkPalette = activeMode === 'dark' ? this.resolvePalette('dark') : null;
    const apply = (item: Contents | undefined, doc: Document | null | undefined) => {
      if (item && (this.hardeningContents.has(item) || this.unloadedContents.has(item))) return;
      if (doc && !documents.has(doc)) {
        documents.add(doc);
        const needsSurfaceSync =
          !shouldNormalizeLightSurfaces ||
          !lightPalette ||
          !this.isLightPublisherSurfaceStateFresh(doc, lightPalette);
        if (needsSurfaceSync) {
          this.restoreLightPublisherSurfaces(doc);
          this.syncPublisherStyles(doc, publisherStyles);
        }
        syncDocumentWritingMode(doc);
        this.applyThemeCssToDocument(doc, this.themeCssForDocument(doc, css));
        if (needsSurfaceSync) {
          if (shouldNormalizeLightSurfaces && lightPalette) {
            this.syncLightPublisherSurfaces(doc, lightPalette);
          } else if (darkPalette && lightPalette) {
            this.syncDarkDiagramSurfaces(doc, darkPalette, lightPalette, publisherStyles);
          }
        }
      }
      if (expandContents && item && typeof item === 'object' && !expanded.has(item)) {
        expanded.add(item);
        (item as unknown as { expand?: () => void }).expand?.();
      }
    };
    for (const item of [...this.getLoadedContents(), ...this.trackedContents]) {
      apply(item, item?.document);
    }
    (this.rendition as unknown as ExpandableRendition | null)?.views?.()?.forEach?.((view) => {
      if (view && typeof view === 'object' && view.displayed !== false) {
        apply(view.contents, view.contents?.document);
      }
    });
  }

  private applyThemeCssToDocument(document: Document | null | undefined, css: string): void {
    if (!document) return;
    if (!this.findHeadStyleById(document, TURNLEAF_STYLE_ID)) {
      this.primeExcludedPublisherFontBaseline(document);
    }
    this.runInternalLightSurfaceWrite(document, () => {
      const head =
        document.head ??
        document.documentElement?.insertBefore(
          document.createElementNS(document.documentElement.namespaceURI, 'head'),
          document.documentElement.firstChild,
        );
      if (!head) return;
      let style = Array.from(head.children).find(
        (element) => element.localName === 'style' && element.id === TURNLEAF_STYLE_ID,
      );
      if (!style) {
        style = document.createElementNS(head.namespaceURI, 'style');
        style.id = TURNLEAF_STYLE_ID;
        head.appendChild(style);
      }
      if (style.textContent !== css) {
        style.textContent = css;
        const cached = this.sectionTextNodeCache.get(document);
        if (cached) {
          cached.styleRevision += 1;
          cached.styleRuleFlags = null;
        }
        this.invalidateVisualIndex(document);
      }
    });
    this.syncExcludedPublisherFontStyles(document);
  }

  private findHeadStyleById(
    document: Document,
    id: string,
  ): (Element & { disabled?: boolean }) | null {
    const head = document.head;
    if (!head) return null;
    for (let i = 0; i < head.children.length; i += 1) {
      const child = head.children[i];
      if (child && child.localName === 'style' && child.id === id) {
        return child as Element & { disabled?: boolean };
      }
    }
    return null;
  }

  private bumpExcludedPublisherFontDomVersion(document: Document): void {
    const current = this.excludedPublisherFontDomVersions.get(document) ?? 0;
    this.excludedPublisherFontDomVersions.set(document, current + 1);
  }

  private primeExcludedPublisherFontBaseline(document: Document | null | undefined): void {
    if (!document) return;
    const appearance = this.appearance ?? defaultAppearance;
    if (!appearance.publisherStyles) return;
    const family = getReaderFontStack(
      appearance.fontFamily,
      this.resolveEffectiveLanguage(document),
    );
    if (!family) return;
    const styleSignature = computeAuthorStyleSignature(document);
    const domVersion = this.excludedPublisherFontDomVersions.get(document) ?? 0;
    const sanitized = this.sanitizedDocuments.has(document);
    const cachedEntry = this.excludedPublisherFontCssCache.get(document);
    if (
      cachedEntry !== undefined &&
      cachedEntry.styleSignature === styleSignature &&
      cachedEntry.domVersion === domVersion &&
      cachedEntry.sanitized === sanitized
    ) {
      return;
    }
    const resolved = this.resolveExcludedPublisherFontCss(document);
    if (resolved === null) return;
    this.excludedPublisherFontCssCache.set(document, {
      styleSignature,
      domVersion,
      sanitized,
      css: resolved,
    });
    this.excludedPublisherFontDocs.add(document);
  }

  private clearExcludedPublisherFontStyles(
    document: Document | null | undefined,
    invalidateCache = true,
  ): void {
    if (!document) return;
    if (invalidateCache) {
      this.excludedPublisherFontCssCache.delete(document);
      this.excludedPublisherFontObservers.get(document)?.disconnect();
      this.excludedPublisherFontObservers.delete(document);
    }
    const existing = this.findHeadStyleById(document, TURNLEAF_EXCLUDED_FONT_STYLE_ID);
    const trackedElements = this.excludedPublisherFontElements.get(document);
    const hasTagged = trackedElements !== undefined && trackedElements.size > 0;
    if (existing || hasTagged) {
      this.runInternalLightSurfaceWrite(document, () => {
        if (trackedElements) {
          for (const element of trackedElements) {
            element.removeAttribute(EXCLUDED_FONT_BUCKET_ATTR);
          }
        }
        existing?.remove();
      });
    }
    this.excludedPublisherFontElements.delete(document);
    if (existing) {
      const cached = this.sectionTextNodeCache.get(document);
      if (cached) {
        cached.styleRevision += 1;
        cached.styleRuleFlags = null;
      }
      this.invalidateVisualIndex(document);
    }
    if (invalidateCache) {
      this.excludedPublisherFontDocs.delete(document);
    }
  }

  private resolveExcludedPublisherFontCss(document: Document): string | null {
    const win = document.defaultView;
    const body = document.body;
    if (!win || !body?.querySelectorAll) {
      return null;
    }
    const candidates = body.querySelectorAll(PUBLISHER_EXCLUDED_FONT_ROOT_SELECTOR);
    const roots: Element[] = [];
    for (const candidate of candidates) {
      if (candidate.parentElement?.closest(PUBLISHER_EXCLUDED_FONT_ROOT_SELECTOR)) continue;
      let hasOverriddenAncestor = false;
      for (let anc = candidate.parentElement; anc && anc !== body; anc = anc.parentElement) {
        if (PROSE_FONT_TARGET_TAG_SET.has(anc.localName.toLowerCase())) {
          hasOverriddenAncestor = true;
          break;
        }
      }
      if (hasOverriddenAncestor) {
        roots.push(candidate);
      }
    }
    if (roots.length === 0) {
      const previousTagged = this.excludedPublisherFontElements.get(document);
      if (previousTagged && previousTagged.size > 0) {
        this.runInternalLightSurfaceWrite(document, () => {
          for (const prev of previousTagged) {
            prev.removeAttribute(EXCLUDED_FONT_BUCKET_ATTR);
          }
        });
        this.excludedPublisherFontElements.delete(document);
      }
      return '';
    }

    const themeStyle = this.findHeadStyleById(document, TURNLEAF_STYLE_ID) as
      (Element & { disabled?: boolean; sheet?: CSSStyleSheet | null }) | null;
    const excludedStyle = this.findHeadStyleById(document, TURNLEAF_EXCLUDED_FONT_STYLE_ID) as
      (Element & { disabled?: boolean; sheet?: CSSStyleSheet | null }) | null;
    const themeEnabled = Boolean(themeStyle && !themeStyle.disabled && !themeStyle.sheet?.disabled);
    const excludedEnabled = Boolean(
      excludedStyle && !excludedStyle.disabled && !excludedStyle.sheet?.disabled,
    );

    let baselineFonts: string[];
    if (!themeEnabled && !excludedEnabled) {
      baselineFonts = roots.map((root) => win.getComputedStyle(root).fontFamily.trim());
    } else {
      baselineFonts = this.runInternalLightSurfaceWrite(document, () => {
        const prevThemeDisabled = Boolean(themeStyle?.disabled || themeStyle?.sheet?.disabled);
        const prevExcludedDisabled = Boolean(
          excludedStyle?.disabled || excludedStyle?.sheet?.disabled,
        );
        try {
          if (themeEnabled) setStyleElementDisabled(themeStyle, true);
          if (excludedEnabled) setStyleElementDisabled(excludedStyle, true);
          return roots.map((root) => win.getComputedStyle(root).fontFamily.trim());
        } finally {
          if (themeEnabled) setStyleElementDisabled(themeStyle, prevThemeDisabled);
          if (excludedEnabled) setStyleElementDisabled(excludedStyle, prevExcludedDisabled);
        }
      });
    }

    const bucketByRawFont = new Map<string, string | null>();
    const bucketBySafeDecl = new Map<string, string>();
    const nextBuckets = new Map<Element, string>();
    const rules: string[] = [];

    for (let i = 0; i < roots.length; i += 1) {
      const baselineFont = baselineFonts[i];
      if (!baselineFont) continue;

      let bucketId = bucketByRawFont.get(baselineFont);
      if (bucketId === undefined) {
        const safeDecl = sanitizeCss(`font-family: ${baselineFont}`, document.baseURI).trim();
        if (!safeDecl) {
          bucketByRawFont.set(baselineFont, null);
          continue;
        }
        const normalizedDecl = safeDecl.endsWith(';') ? safeDecl : `${safeDecl};`;
        const existingBucket = bucketBySafeDecl.get(normalizedDecl);
        if (existingBucket !== undefined) {
          bucketId = existingBucket;
        } else {
          bucketId = String(rules.length);
          bucketBySafeDecl.set(normalizedDecl, bucketId);
          rules.push(`:where([${EXCLUDED_FONT_BUCKET_ATTR}="${bucketId}"]) { ${normalizedDecl} }`);
        }
        bucketByRawFont.set(baselineFont, bucketId);
      }

      if (bucketId !== null) {
        nextBuckets.set(roots[i]!, bucketId);
      }
    }

    const previousTagged = this.excludedPublisherFontElements.get(document);
    let hasAttrWrites = false;
    if (previousTagged) {
      for (const prev of previousTagged) {
        if (!nextBuckets.has(prev)) {
          hasAttrWrites = true;
          break;
        }
      }
    }
    if (!hasAttrWrites) {
      for (const [element, bucket] of nextBuckets) {
        if (element.getAttribute(EXCLUDED_FONT_BUCKET_ATTR) !== bucket) {
          hasAttrWrites = true;
          break;
        }
      }
    }
    if (hasAttrWrites) {
      this.runInternalLightSurfaceWrite(document, () => {
        if (previousTagged) {
          for (const prev of previousTagged) {
            if (!nextBuckets.has(prev)) {
              prev.removeAttribute(EXCLUDED_FONT_BUCKET_ATTR);
            }
          }
        }
        for (const [element, bucket] of nextBuckets) {
          if (element.getAttribute(EXCLUDED_FONT_BUCKET_ATTR) !== bucket) {
            element.setAttribute(EXCLUDED_FONT_BUCKET_ATTR, bucket);
          }
        }
      });
    }
    if (nextBuckets.size > 0) {
      this.excludedPublisherFontElements.set(document, new Set(nextBuckets.keys()));
    } else {
      this.excludedPublisherFontElements.delete(document);
    }

    return rules.join('\n');
  }

  private syncExcludedPublisherFontStyles(document: Document | null | undefined): void {
    if (!document) return;
    const appearance = this.appearance ?? defaultAppearance;
    const family = getReaderFontStack(
      appearance.fontFamily,
      this.resolveEffectiveLanguage(document),
    );
    if (!appearance.publisherStyles || !family) {
      this.clearExcludedPublisherFontStyles(document);
      return;
    }

    if (
      !this.excludedPublisherFontObservers.has(document) &&
      typeof MutationObserver === 'function' &&
      document.documentElement
    ) {
      const observer = new MutationObserver((records) => {
        if (this.destroyed) return;
        let relevantChange = false;
        for (const record of records) {
          if (record.type !== 'childList') continue;
          const target = record.target;
          if (isInternalReaderStyleElement(target)) continue;
          if (isAuthorStyleOrLinkElement(target)) {
            relevantChange = true;
            break;
          }
          for (const node of record.addedNodes) {
            if (nodeAffectsExcludedPublisherFonts(node)) {
              relevantChange = true;
              break;
            }
          }
          if (relevantChange) break;
          for (const node of record.removedNodes) {
            if (nodeAffectsExcludedPublisherFonts(node)) {
              relevantChange = true;
              break;
            }
          }
          if (relevantChange) break;
        }
        if (!relevantChange) return;
        this.bumpExcludedPublisherFontDomVersion(document);
        this.excludedPublisherFontCssCache.delete(document);
        const currentAppearance = this.appearance ?? defaultAppearance;
        if (
          currentAppearance.publisherStyles &&
          getReaderFontStack(currentAppearance.fontFamily, this.resolveEffectiveLanguage(document))
        ) {
          this.syncExcludedPublisherFontStyles(document);
        }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      this.excludedPublisherFontObservers.set(document, observer);
    }

    if (document.defaultView && typeof document.querySelectorAll === 'function') {
      for (const link of document.querySelectorAll('link')) {
        if (
          !this.pendingExcludedFontLinks.has(link) &&
          isStylesheetLink(link) &&
          !link.disabled &&
          (link.getAttribute('media') ?? '').trim().toLowerCase() !== 'not all' &&
          !link.sheet
        ) {
          this.pendingExcludedFontLinks.add(link);
          link.addEventListener(
            'load',
            () => {
              this.pendingExcludedFontLinks.delete(link);
              if (this.destroyed) return;
              this.excludedPublisherFontCssCache.delete(document);
              this.syncExcludedPublisherFontStyles(document);
            },
            { once: true },
          );
        }
      }
    }

    const styleSignature = computeAuthorStyleSignature(document);
    const domVersion = this.excludedPublisherFontDomVersions.get(document) ?? 0;
    const sanitized = this.sanitizedDocuments.has(document);
    const cachedEntry = this.excludedPublisherFontCssCache.get(document);
    let excludedCss: string;
    if (
      cachedEntry !== undefined &&
      cachedEntry.styleSignature === styleSignature &&
      cachedEntry.domVersion === domVersion &&
      cachedEntry.sanitized === sanitized
    ) {
      excludedCss = cachedEntry.css;
    } else {
      const resolved = this.resolveExcludedPublisherFontCss(document);
      if (resolved === null) return;
      excludedCss = resolved;
      this.excludedPublisherFontCssCache.set(document, {
        styleSignature,
        domVersion,
        sanitized,
        css: excludedCss,
      });
      this.excludedPublisherFontDocs.add(document);
    }

    if (!excludedCss) {
      this.clearExcludedPublisherFontStyles(document, false);
      return;
    }

    this.runInternalLightSurfaceWrite(document, () => {
      const head =
        document.head ??
        document.documentElement?.insertBefore(
          document.createElementNS(document.documentElement.namespaceURI, 'head'),
          document.documentElement.firstChild,
        );
      if (!head) return;
      let style = this.findHeadStyleById(document, TURNLEAF_EXCLUDED_FONT_STYLE_ID);
      if (!style) {
        style = document.createElementNS(head.namespaceURI, 'style');
        style.id = TURNLEAF_EXCLUDED_FONT_STYLE_ID;
        head.appendChild(style);
      }
      this.excludedPublisherFontDocs.add(document);
      if (style.textContent !== excludedCss) {
        style.textContent = excludedCss;
        const cached = this.sectionTextNodeCache.get(document);
        if (cached) {
          cached.styleRevision += 1;
          cached.styleRuleFlags = null;
        }
        this.invalidateVisualIndex(document);
      }
    });
  }

  private resolveAdjacentLinearTurnSection(
    beforeLocation: Location | null | undefined,
    beforePosition: { pageIndex: number; pageCount: number } | null,
    afterLocation: Location | null | undefined,
    direction: 'next' | 'previous',
  ): SpineSection | null {
    const { sections, linearSections, indexes, linearSectionOrder, sectionPositions, hrefs } =
      this.getSpine();
    if (linearSections.length === 0) return null;

    const resolveSection = (location: Location | null | undefined): SpineSection | undefined => {
      const start = location?.start;
      if (!start) return undefined;
      const byIndex = sections[start.index];
      if (byIndex && this.matchesSpineHref(start.href, byIndex.href)) {
        return byIndex;
      }
      const matchedHref = indexes.has(start.href)
        ? start.href
        : (matchSpineHref(start.href, hrefs) ?? start.href);
      const foundIndex = indexes.get(matchedHref);
      return foundIndex !== undefined ? sections[foundIndex] : undefined;
    };

    const findAdjacent = (pivotPosition: number): SpineSection | null => {
      if (direction === 'next') {
        for (const candidate of linearSections) {
          const candidatePosition = sectionPositions.get(candidate) ?? candidate.index;
          if (candidatePosition > pivotPosition) return candidate;
        }
        return null;
      }
      for (let idx = linearSections.length - 1; idx >= 0; idx -= 1) {
        const candidate = linearSections[idx]!;
        const candidatePosition = sectionPositions.get(candidate) ?? candidate.index;
        if (candidatePosition < pivotPosition) return candidate;
      }
      return null;
    };

    const beforeSection = resolveSection(beforeLocation);
    const afterSection = resolveSection(afterLocation);

    if (afterSection && !linearSectionOrder.has(afterSection) && afterSection !== beforeSection) {
      const pivotPosition = sectionPositions.get(afterSection) ?? afterSection.index;
      return findAdjacent(pivotPosition);
    }

    if (beforeSection && (beforeSection.linear === false || this.isScrolledFlow())) {
      const atBoundary =
        this.isScrolledFlow() ||
        (direction === 'next'
          ? !beforePosition || beforePosition.pageIndex >= beforePosition.pageCount - 1
          : !beforePosition || beforePosition.pageIndex <= 0);
      const afterPosition = afterLocation?.start ? this.locationPagePosition(afterLocation) : null;
      const moved = Boolean(
        beforeLocation?.start &&
        afterLocation?.start &&
        (afterLocation.start.index !== beforeLocation.start.index ||
          afterLocation.start.href !== beforeLocation.start.href ||
          afterLocation.start.cfi !== beforeLocation.start.cfi ||
          afterPosition?.pageIndex !== beforePosition?.pageIndex),
      );
      if (atBoundary && !moved) {
        const pivotPosition = sectionPositions.get(beforeSection) ?? beforeSection.index;
        return findAdjacent(pivotPosition);
      }
    }

    return null;
  }

  private getSpine(): NonNullable<ReaderSession['spine']> {
    if (this.spine) return this.spine;
    const sections: SpineSection[] = [];
    const indexes = new Map<string, number>();
    const sectionPositions = new Map<SpineSection, number>();
    const spineHrefs: string[] = [];
    this.book.spine.each((section: SpineSection) => {
      const position = sections.length;
      if (!indexes.has(section.href)) indexes.set(section.href, position);
      sectionPositions.set(section, position);
      sections.push(section);
      spineHrefs.push(section.href);
    });
    this.guardSpineSections(this.book as unknown as EpubBookLike, sections);
    const primaryLinear = sections.filter((section) => section.linear !== false);
    const linearSections = primaryLinear.length > 0 ? primaryLinear : sections;
    const linearIndexes = new Map<string, number>();
    const linearSectionOrder = new Map<SpineSection, number>();
    linearSections.forEach((section, linearIndex) => {
      linearSectionOrder.set(section, linearIndex);
      if (!linearIndexes.has(section.href)) {
        linearIndexes.set(section.href, linearIndex);
      }
    });
    const hrefs = createSpineHrefLookup(spineHrefs);
    this.spine = {
      sections,
      linearSections,
      indexes,
      linearIndexes,
      linearSectionOrder,
      sectionPositions,
      hrefs,
      spineHrefs,
    };
    return this.spine;
  }

  private navigationBasePath(): string {
    const packaging = (
      this.book as typeof this.book & {
        packaging?: { navPath?: string | false; ncxPath?: string | false };
      }
    ).packaging;
    const navPath = typeof packaging?.navPath === 'string' ? packaging.navPath.trim() : '';
    if (navPath) return navPath;
    const ncxPath = typeof packaging?.ncxPath === 'string' ? packaging.ncxPath.trim() : '';
    return ncxPath;
  }

  private resolveDisplayTarget(href: string): string {
    const trimmed = href.trim();
    if (!trimmed) return href;
    if (trimmed.startsWith('#')) {
      const spineById = (
        this.book.spine as typeof this.book.spine & {
          spineById?: Record<string, number | undefined>;
        }
      ).spineById;
      if (spineById && spineById[trimmed.slice(1)] !== undefined) {
        return trimmed;
      }
    }
    const { hrefs } = this.getSpine();
    const currentHref = this.current?.start.href ?? this.rendition?.location?.start.href ?? null;
    return resolveDisplayHref(trimmed, this.navigationBasePath(), hrefs, currentHref);
  }

  private locationPagePosition(location: Location): { pageIndex: number; pageCount: number } {
    const divisor = this.activeSpreadDivisor(location);
    const pageCount = Math.max(1, Math.ceil(location.start.displayed.total / divisor));
    const pageIndex = this.pageIndex(
      location.start.displayed.page,
      pageCount,
      divisor,
      location.start.href,
      location.start.index,
    );
    return { pageIndex, pageCount };
  }

  private pageIndex(
    displayedPage: number,
    pageCount: number,
    divisor: number,
    sectionHref: string | null = null,
    sectionIndex: number | null = null,
  ): number {
    const displayedIndex = Math.min(
      pageCount - 1,
      Math.max(0, Math.floor((displayedPage - 1) / divisor)),
    );
    const container = this.epubContainer;
    if (pageCount > 1 && container) {
      if (this.isScrolledFlow()) {
        const pageHeight = this.resolveScrolledPageHeight(container);
        if (pageHeight > 0 && (container.scrollHeight > pageHeight || container.scrollTop > 0)) {
          const viewTop = this.resolveScrolledSectionViewTop(container, sectionHref, sectionIndex);
          const relativeScrollTop = Math.max(0, container.scrollTop - viewTop);
          return Math.min(pageCount - 1, Math.max(0, Math.round(relativeScrollTop / pageHeight)));
        }
      } else if (this.getAxis() === 'vertical') {
        if (container.clientHeight > 0 && container.scrollTop > 0) {
          const scrolledIndex = Math.min(
            pageCount - 1,
            Math.round(container.scrollTop / container.clientHeight),
          );
          return Math.max(displayedIndex, scrolledIndex);
        }
      } else if (
        container.clientWidth > 0 &&
        container.scrollLeft > 0 &&
        this.getDirection() === 'ltr'
      ) {
        const scrolledIndex = Math.min(
          pageCount - 1,
          Math.round(container.scrollLeft / container.clientWidth),
        );
        return Math.max(displayedIndex, scrolledIndex);
      }
    }
    return displayedIndex;
  }

  /** Sepia renders through the light-surface pipeline; `system` follows the OS. */
  private colorSchemeFor(mode: ReadingMode): 'light' | 'dark' {
    if (mode !== 'system') return readingColorScheme(mode);
    return typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: light)').matches
      ? 'light'
      : 'dark';
  }

  private resolvePalette(mode: ReadingMode): ResolvedReaderPalette {
    const resolvedMode: ResolvedReadingMode =
      mode !== 'system'
        ? mode
        : typeof window !== 'undefined' &&
            typeof window.matchMedia === 'function' &&
            window.matchMedia('(prefers-color-scheme: light)').matches
          ? 'light'
          : 'dark';
    const root = document.documentElement;
    const theme = root.dataset.theme ?? '';
    const cacheKey = `${resolvedMode}\0${theme}\0${root.dataset.mode ?? ''}\0${root.getAttribute('style') ?? ''}`;
    const cached = this.paletteCache.get(cacheKey);
    if (cached) return cached;
    const computed = getComputedStyle(root);
    const readToken = (token: string) => computed.getPropertyValue(token);
    const resolved = resolveReaderPalette(resolvedMode, readToken, {
      eink: theme === 'eink',
    });
    this.paletteCache.set(cacheKey, resolved);
    if (resolvedMode === 'dark') {
      const lightKey = `light\0${theme}\0${root.dataset.mode ?? ''}\0${root.getAttribute('style') ?? ''}`;
      if (!this.paletteCache.has(lightKey)) {
        this.paletteCache.set(
          lightKey,
          resolveReaderPalette('light', readToken, { eink: theme === 'eink' }),
        );
      }
    }
    return resolved;
  }

  private syncHighlightUnderlayStacking(): void {
    const root = this.viewportTarget;
    if (!root) return;
    for (const svg of root.querySelectorAll<SVGElement>('.epub-view > svg')) {
      svg.style.zIndex = '0';
    }
    for (const frame of root.querySelectorAll<HTMLElement>('.epub-view > iframe')) {
      frame.style.position = 'relative';
      frame.style.zIndex = '1';
      frame.style.backgroundColor = 'transparent';
    }
  }
}
