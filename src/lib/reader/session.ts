import ePub, { type Contents, type Location, type Rendition } from 'epubjs';
import { activeElement } from '../a11y/modal-focus';
import { defaultAppearance, type Appearance, type ReadingMode } from './appearance';
import {
  MAX_STORED_EXCERPT_LENGTH,
  buildDocumentTextMap,
  extractSelectionContext,
  findExcerptMatchInDocument,
  findExcerptRangeInDocument,
  getEpubCfiConstructor,
  normalizeSpineHref,
  normalizeWhitespace,
  parseRuntimeCfi,
  recordRangeInTextMap,
  validateAndClampReadingCfi,
  validateHighlightRangeInDocument,
  type ClaimedTextSpan,
  type DocumentTextMap,
  type EpubCfiConstructor,
  type ReaderAnnotationDisplayResult,
  type ReaderCfiDisplayStatus,
  type ReaderHighlightInput,
  type ReaderHighlightResolution,
  type RenderedEpubView,
  type RuntimeParsedCfi,
} from './cfi-anchors';
import {
  LIGHT_PUBLISHER_MAX_TINT_ALPHA,
  blendRgb,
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
  normalizeReaderSearchQuery,
  searchSectionMatches,
  selectChapterStepMatch,
  sortChapterSearchMatches,
  type ReaderSearchExcerptSegment,
  type ReaderSearchCursor,
  type ReaderSectionSearchCursor,
  type ReaderSearchResult,
  type ReaderSearchStepDirection,
} from './search';
import { hasInteractiveReaderFocus } from './interactive-focus';
import { parseKavitaXPath, resolveContentXPath, toKavitaXPath } from './kavita-xpath';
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

export {
  findExcerptRangeInDocument,
  type ReaderAnnotationDisplayResult,
  type ReaderCfiDisplayStatus,
  type ReaderHighlightInput,
  type ReaderHighlightResolution,
};
export type { TocItem } from './toc';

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

export type ReaderLocationOrigin = 'jump' | 'link' | 'navigation' | 'restore' | 'search';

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
  sectionCount: number,
): { sectionIndex: number; sectionProgress: number } | null {
  if (!Number.isFinite(percentage) || sectionCount <= 0) return null;
  const clamped = Math.max(0, Math.min(1, percentage));
  if (clamped >= 1) {
    return { sectionIndex: sectionCount - 1, sectionProgress: 1 };
  }
  const scaled = Math.max(0, Math.min(sectionCount - 1e-7, clamped * sectionCount + 1e-9));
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
  href?: string;
  prefix?: string;
  suffix?: string;
}

export { hasInteractiveReaderFocus } from './interactive-focus';

export interface ReaderIllustration {
  src: string;
  alt: string;
  caption: string;
  naturalWidth: number;
  naturalHeight: number;
  revokeOnClose: boolean;
}

export interface ResolvedAnnotationLocation {
  href: string;
  spineIndex: number;
  percentage: number;
}

const CFI_STEP_PATTERN = /^(\d+)(?:\[.*\])?$/;

export function parseCfiSpineIndex(cfi: string): number | null {
  const trimmed = cfi.trim();
  if (!trimmed.startsWith('epubcfi(/') || !trimmed.endsWith(')')) return null;
  const inner = trimmed.slice(8, -1);
  const bangIndex = inner.indexOf('!');
  if (bangIndex <= 0) return null;
  const base = inner.slice(0, bangIndex);
  if (!base.startsWith('/')) return null;
  const steps = base.slice(1).split('/');
  if (steps.length !== 2) return null;
  const spineStepMatch = CFI_STEP_PATTERN.exec(steps[0] ?? '');
  const itemStepMatch = CFI_STEP_PATTERN.exec(steps[1] ?? '');
  if (!spineStepMatch?.[1] || !itemStepMatch?.[1]) return null;
  const spineStep = Number(spineStepMatch[1]);
  const itemStep = Number(itemStepMatch[1]);
  if (
    !Number.isSafeInteger(spineStep) ||
    !Number.isSafeInteger(itemStep) ||
    spineStep < 2 ||
    spineStep % 2 !== 0 ||
    itemStep < 2 ||
    itemStep % 2 !== 0
  ) {
    return null;
  }
  return itemStep / 2 - 1;
}

export type ReaderKeyboardAction = 'next' | 'previous' | 'clear-selection' | null;
export type ReaderReadingDirection = 'ltr' | 'rtl';
export type ReaderTapZone = 'previous' | 'center' | 'next';

const POINTER_DRAG_SLOP_PX = 10;
const SWIPE_MIN_DISTANCE_PX = 16;
const SWIPE_DIRECTION_RATIO = 1.5;
const SWIPE_MAX_DURATION_MS = 600;
const TOUCH_CLICK_SUPPRESS_MS = 400;

export function resolveReaderSwipeAction(
  deltaX: number,
  deltaY: number,
  elapsedMs: number,
  direction: ReaderReadingDirection = 'ltr',
): 'previous' | 'next' | null {
  const absX = Math.abs(deltaX);
  const absY = Math.abs(deltaY);
  if (
    absX < SWIPE_MIN_DISTANCE_PX ||
    absX <= SWIPE_DIRECTION_RATIO * absY ||
    elapsedMs < 0 ||
    elapsedMs > SWIPE_MAX_DURATION_MS
  ) {
    return null;
  }
  if (direction === 'rtl') {
    return deltaX > 0 ? 'next' : 'previous';
  }
  return deltaX < 0 ? 'next' : 'previous';
}

export function resolveReaderTapZone(
  xRatio: number,
  yRatio: number,
  direction: ReaderReadingDirection = 'ltr',
): ReaderTapZone {
  const inlineRatio = direction === 'rtl' ? 1 - xRatio : xRatio;
  if (inlineRatio < 0.25) return 'previous';
  if (inlineRatio <= 0.58 && yRatio <= 0.65) return 'center';
  return 'next';
}

export function resolveReaderKeyboardAction(
  event: KeyboardEvent,
  options: {
    hasOpenPanel?: boolean;
    hasSelection?: boolean;
    direction?: ReaderDirection;
    axis?: ReaderAxis;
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
  const rtl = options.direction === 'rtl';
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
  id?: string | null;
  idref?: string | null;
  cfiBase?: string;
  href: string;
  index: number;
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
  settings?:
    | {
        replacements?: string | undefined;
        archive?: EpubArchiveLike | undefined;
        resolver?: ((href: string) => string) | undefined;
        request?: ((path: string, type: string) => Promise<string> | undefined) | undefined;
      }
    | undefined;
  substitute?: ((content: string, url?: string) => string) | undefined;
  createUrl?: ((url: string) => Promise<string>) | undefined;
  replaceCss?: ((archive?: unknown, resolver?: unknown) => Promise<unknown>) | undefined;
  createCssFile?:
    | ((href: string, archive?: unknown, resolver?: unknown) => Promise<string | undefined>)
    | undefined;
}

export interface EpubBookLike {
  archived?: boolean | undefined;
  archive?: EpubArchiveLike | undefined;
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

const TURNLEAF_STYLE_ID = 'epubjs-inserted-css-turnleaf';
const MAX_RESIZE_DISPLAY_ATTEMPTS = 4;

interface ActiveDisplayContext {
  generation: number;
  signal: AbortSignal;
  isAborted: () => boolean;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const SELECTION_DEBOUNCE_MS = 120;

interface EpubRuntimeContents {
  document: Document;
  window: Window;
  cfiBase?: string;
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
  section?: { index?: number; href?: string; cfiBase?: string };
  element?: HTMLElement;
  iframe?: HTMLIFrameElement;
  contents?: EpubRuntimeContents;
  on?: (event: string, listener: () => void) => void;
  off?: (event: string, listener: () => void) => void;
}

interface ActiveHighlightViewState {
  sectionIndex: number | null;
  sectionHref: string;
  candidateSignature: string;
  overlay: SVGSVGElement | null;
  contents: Contents | null;
  onResize: (() => void) | null;
}

interface ViewHighlightCandidate {
  annotation: ReaderHighlightInput;
  parsed: RuntimeParsedCfi | null;
  authoritative: boolean;
}

function buildHighlightCandidateSignature(
  candidates: ReadonlyArray<{ annotation: ReaderHighlightInput }>,
): string {
  if (candidates.length === 0) return '';
  return candidates
    .map(({ annotation }) =>
      [
        annotation.id ?? '',
        annotation.cfi.trim(),
        annotation.href ?? '',
        annotation.excerpt ?? '',
        annotation.prefix ?? '',
        annotation.suffix ?? '',
      ].join('\u001f'),
    )
    .join('\u001e');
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
  element?: { style?: { visibility?: string } | undefined } | undefined;
  stopExpanding?: boolean | undefined;
  load?: ((...args: unknown[]) => Promise<unknown>) | undefined;
  render?: ((...args: unknown[]) => Promise<unknown>) | undefined;
  display?: ((...args: unknown[]) => Promise<unknown>) | undefined;
  hide?: ((...args: unknown[]) => unknown) | undefined;
  destroy?: ((...args: unknown[]) => unknown) | undefined;
  expand?: ((force?: boolean) => void) | undefined;
  width?: (() => unknown) | undefined;
  pane?: { render?: (() => void) | undefined } | undefined;
}

interface ActiveRenditionDisplay {
  readonly target: string | undefined;
  readonly generation: number;
  readonly isAborted: () => boolean;
  readonly shouldSuppressReportLocation: () => boolean;
  readonly managerPromises: Promise<unknown>[];
  readonly pendingViews: Set<() => void>;
}

interface RenditionViewCollection {
  length?: number | undefined;
  forEach?: ((callback: (view: ExpandableView) => void) => void) | undefined;
}

interface QueuedRenditionTask {
  task?: ((...args: unknown[]) => unknown) | undefined;
  args?: IArguments | unknown[] | undefined;
  dropPendingReport?: (() => void) | undefined;
  deferred?:
    | {
        resolve?: ((value?: unknown) => void) | undefined;
        reject?: ((reason?: unknown) => void) | undefined;
      }
    | undefined;
  promise?: Promise<unknown> | undefined;
}

interface AbortedDisplayGuard {
  target: string | undefined;
  collapsedTargetCfi: string | null;
  targetSectionHref: string | null;
  preDisplayCfi: string | null;
  preDisplayHref: string;
  preDisplayLocation: Location | null;
  abortedAtGeneration: number;
  standaloneAbort: boolean;
  restoredAtGeneration: number | null;
  settled: boolean;
}

interface ExpandableRendition {
  q?:
    | {
        _q?: QueuedRenditionTask[] | undefined;
        enqueue?: ((...args: unknown[]) => Promise<unknown>) | undefined;
      }
    | undefined;
  _display?: ((...args: unknown[]) => unknown) | undefined;
  reportLocation?: ((...args: unknown[]) => unknown) | undefined;
  located?: ((location: unknown) => Location | undefined) | undefined;
  emit?: ((event: string, ...args: unknown[]) => unknown) | undefined;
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
        display?: ((...args: unknown[]) => unknown) | undefined;
        clear?: ((...args: unknown[]) => unknown) | undefined;
        createView?: ((...args: unknown[]) => ExpandableView) | undefined;
        currentLocation?: (() => unknown) | undefined;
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
}

interface EpubManagerInternal {
  isPaginated?: boolean;
  writingMode?: string;
  layout?: EpubLayoutInternal;
  container?: HTMLElement;
  settings?: {
    axis?: string;
    direction?: string;
    gap?: number;
    offset?: number;
  };
  views?: {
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

const AUTHOR_COLOR_PROPERTIES = new Set([
  'color',
  'background',
  'background-color',
  'background-image',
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

interface IndexedLink {
  link: HTMLElement;
  rects: DOMRect[];
}

interface ContentLinkState {
  links: HTMLElement[];
  visibleLinks: Set<HTMLElement>;
  buckets: Map<number, IndexedLink[]>;
  wideLinks: IndexedLink[];
  bucketWidth: number;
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
const MAX_COLUMN_MEASURE_EM = 30;

export interface ReaderPaginationLayout {
  columns: 1 | 2;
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
  appearance: Pick<Appearance, 'fontSize' | 'margin'>,
): ReaderPaginationLayout {
  const safeFontSize =
    Number.isFinite(appearance.fontSize) && appearance.fontSize > 0
      ? Math.min(34, Math.max(14, appearance.fontSize))
      : defaultAppearance.fontSize;
  const safeMargin =
    Number.isFinite(appearance.margin) && appearance.margin >= 0
      ? Math.min(56, Math.max(8, Math.round(appearance.margin)))
      : defaultAppearance.margin;
  const gap = safeMargin * 2;
  const minColumnWidth = Math.ceil(MIN_SPREAD_COLUMN_MEASURE_EM * safeFontSize);
  const maxColumnWidth = Math.floor(MAX_COLUMN_MEASURE_EM * safeFontSize);
  const minSpreadWidth = Math.max(BASE_MIN_SPREAD_WIDTH_PX, 2 * (minColumnWidth + gap));
  const normalizedWidth = Math.max(0, Math.floor(viewportWidth));
  const normalizedHeight = Math.max(0, Math.floor(viewportHeight));

  if (normalizedWidth <= 0 || normalizedHeight <= 0) {
    return {
      columns: 1,
      gap,
      minSpreadWidth,
      stageWidth: 0,
      stageHeight: 0,
    };
  }

  if (normalizedWidth >= minSpreadWidth) {
    const evenViewportWidth = normalizedWidth - (normalizedWidth % 2);
    const maxSpreadStageWidth = 2 * (maxColumnWidth + gap);
    return {
      columns: 2,
      gap,
      minSpreadWidth,
      stageWidth: Math.max(2, Math.min(evenViewportWidth, maxSpreadStageWidth)),
      stageHeight: normalizedHeight,
    };
  }

  const maxSingleStageWidth = maxColumnWidth + gap;
  return {
    columns: 1,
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

interface CachedSectionTextNodes {
  root: Element;
  nodes: Text[];
  nodesDirty: boolean;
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
  turnSequence: number;
  generation: number;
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

function appendCssRulesHash(hash: number, rules: CSSRuleList | undefined | null): number {
  if (!rules) return hash;
  let h = fnv1aUpdateNumber(hash, rules.length);
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (!rule) continue;
    h = fnv1aUpdateString(h, rule.cssText ?? '');
  }
  return h;
}

function documentStylesMentionTabIndex(doc: Document): boolean {
  const sheets = doc.styleSheets;
  if (sheets) {
    for (let i = 0; i < sheets.length; i += 1) {
      const sheet = sheets[i];
      if (!sheet) continue;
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
    if (styleElements[i]?.textContent?.toLowerCase().includes('tabindex')) return true;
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

function captureDocumentLayoutSignature(doc: Document, root: Element): string {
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

  const sheets = doc.styleSheets;
  if (sheets) {
    hash = fnv1aUpdateNumber(hash, sheets.length);
    for (let i = 0; i < sheets.length; i += 1) {
      const sheet = sheets[i];
      if (!sheet) continue;
      hash = fnv1aUpdateNumber(hash, sheet.disabled ? 1 : 0);
      hash = fnv1aUpdateString(hash, sheet.media?.mediaText ?? '');
      try {
        hash = appendCssRulesHash(hash, sheet.cssRules);
      } catch {
        const ownerText = (sheet.ownerNode as Element | null)?.textContent ?? '';
        hash = fnv1aUpdateString(hash, ownerText);
      }
    }
  }

  const images = root.getElementsByTagName('img');
  hash = fnv1aUpdateNumber(hash, images.length);
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i]!;
    hash = fnv1aUpdateNumber(hash, img.complete ? 1 : 0);
    hash = fnv1aUpdateNumber(hash, img.naturalWidth || 0);
    hash = fnv1aUpdateNumber(hash, img.naturalHeight || 0);
    hash = fnv1aUpdateNumber(hash, img.width || 0);
    hash = fnv1aUpdateNumber(hash, img.height || 0);
  }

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

function sanitizeSrcset(value: string, baseURI?: string | undefined): string | null {
  const candidates = value
    .split(',')
    .map((candidate) => candidate.trim())
    .filter(Boolean)
    .map((candidate) => {
      const match = candidate.match(/^(\S+)(?:\s+(.+))?$/);
      if (!match?.[1] || !isSafeEpubReference(match[1], 'resource', baseURI)) return null;
      return match[2] ? `${match[1]} ${match[2]}` : match[1];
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
  return value.trim().toLowerCase().startsWith('vertical');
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

function computeDocumentWritingModeSignature(document: Document): string {
  const rootStyle = document.documentElement?.getAttribute('style') ?? '';
  const bodyStyle = document.body?.getAttribute('style') ?? '';
  const hasView = document.defaultView ? '1' : '0';
  const styles = document.getElementsByTagName('style');
  let stylePart = String(styles.length);
  for (let i = 0; i < styles.length; i += 1) {
    const styleEl = styles[i]!;
    stylePart += `:${styleEl.getAttribute('media') ?? ''}:${styleEl.textContent?.length ?? 0}`;
  }
  return `${hasView}|${rootStyle}|${bodyStyle}|${stylePart}`;
}

function extractStylesheetWritingMode(document: Document, element: Element): string {
  let resolved = '';
  const styles = document.getElementsByTagName('style');
  for (let i = 0; i < styles.length; i += 1) {
    const styleEl = styles[i]!;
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
  const view = element.ownerDocument?.defaultView;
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
  return element.ownerDocument ? extractStylesheetWritingMode(element.ownerDocument, element) : '';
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

export function sanitizeCss(value: string, baseURI?: string | undefined): string {
  try {
    return sanitizePlainOrTokenizedCss(value, baseURI, (reference) =>
      defaultCssResourceResolver(reference, baseURI),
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

function extractIllustrationText(element: Element): { alt: string; caption: string } {
  const resolveAriaLabelledBy = (): string => {
    const ids = (element.getAttribute('aria-labelledby') ?? '').trim().split(/\s+/).filter(Boolean);
    if (ids.length === 0) return '';
    const ownerDoc = element.ownerDocument;
    return ids
      .map((id) => ownerDoc?.getElementById(id)?.textContent ?? '')
      .filter(Boolean)
      .join(' ');
  };
  let rawAlt = '';
  if (element.localName === 'img') {
    rawAlt =
      element.getAttribute('alt') ?? element.getAttribute('aria-label') ?? resolveAriaLabelledBy();
  } else if (element.localName === 'svg') {
    const ariaLabel = element.getAttribute('aria-label') ?? '';
    const labelledBy = resolveAriaLabelledBy();
    const titleText = element.querySelector('title')?.textContent ?? '';
    const descText = element.querySelector('desc')?.textContent ?? '';
    rawAlt = ariaLabel || labelledBy || titleText || descText;
  }
  const figure = element.closest('figure');
  const rawCaption = figure?.querySelector('figcaption')?.textContent ?? '';
  return {
    alt: normalizePassageText(rawAlt),
    caption: normalizePassageText(rawCaption),
  };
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
        replacement.setAttribute(attribute.localName || attribute.name, attribute.value);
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
    throw new Error('EPUB XHTML failed HTML reparse safety verification.');
  }
  const firstHeadChild = reparsed.head?.firstElementChild;
  if (
    !firstHeadChild ||
    firstHeadChild.localName.toLowerCase() !== 'meta' ||
    getAttributeCaseInsensitive(firstHeadChild, 'http-equiv')?.toLowerCase() !==
      'content-security-policy' ||
    getAttributeCaseInsensitive(firstHeadChild, 'content') !== EPUB_CONTENT_SECURITY_POLICY
  ) {
    throw new Error('EPUB Content-Security-Policy meta lost during HTML reparse.');
  }

  let baseCount = 0;
  let policyCount = 0;
  for (const element of reparsed.querySelectorAll('*')) {
    const tag = element.localName.toLowerCase();
    if (FORBIDDEN_EPUB_ELEMENTS.has(tag) || tag === 'link') {
      throw new Error(`Unsafe element <${tag}> survived XHTML-to-HTML reparse.`);
    }
    if (tag === 'base') {
      baseCount += 1;
      const href = getAttributeCaseInsensitive(element, 'href') ?? '';
      if (baseCount > 1 || !isSafeBaseReference(href, document)) {
        throw new Error('Unsafe <base> element survived XHTML-to-HTML reparse.');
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
          throw new Error('Unsafe <meta http-equiv> survived XHTML-to-HTML reparse.');
        }
      }
      if (getAttributeCaseInsensitive(element, 'name')?.toLowerCase() === 'referrer') {
        throw new Error('Unsafe <meta name="referrer"> survived XHTML-to-HTML reparse.');
      }
    }
    if (tag === 'style') {
      if (getAttributeCaseInsensitive(element, FONT_STYLE_ATTR) !== null) {
        throw new Error('Untrusted font style survived XHTML-to-HTML reparse.');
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
        throw new Error('Unsanitized CSS @import survived XHTML-to-HTML reparse.');
      }
    }
    for (const attribute of element.attributes) {
      const name = attribute.name.toLowerCase();
      const localName = attribute.localName.toLowerCase();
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
        throw new Error(`Unsafe attribute "${attribute.name}" survived XHTML-to-HTML reparse.`);
      }
      if (
        name === 'srcset' ||
        localName === 'srcset' ||
        name === 'imagesrcset' ||
        localName === 'imagesrcset'
      ) {
        if (sanitizeSrcset(attribute.value, document.baseURI) !== attribute.value) {
          throw new Error('Unsafe srcset survived XHTML-to-HTML reparse.');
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
          throw new Error('Unsafe inline style survived XHTML-to-HTML reparse.');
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
        throw new Error(
          `Unsafe resource reference "${attribute.name}" survived XHTML-to-HTML reparse.`,
        );
      }
    }
  }
  if (policyCount !== 1) {
    throw new Error('Duplicate or missing EPUB Content-Security-Policy meta after HTML reparse.');
  }
}

export async function sanitizeEpubDocument(
  document: Document,
  stylesheetCache: StylesheetCache = new Map(),
  resolveStylesheet?: StylesheetResolver | undefined,
): Promise<void> {
  if (hasDocumentParserError(document)) {
    resetDocumentToEmptyShell(document);
    throw new Error('EPUB document contains XML parser error.');
  }
  sanitizeXmlToHtmlHazards(document);
  if (!document.documentElement) {
    resetDocumentToEmptyShell(document);
    throw new Error('EPUB document root element is missing.');
  }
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
    if (tag === 'title') {
      const titleText = element.textContent ?? '';
      if (!titleText) {
        element.remove();
      } else if (element.localName !== 'title') {
        const ns = element.namespaceURI;
        const normalizedTitle = ns
          ? document.createElementNS(ns, 'title')
          : document.createElement('title');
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

    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      const localName = attribute.localName.toLowerCase();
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
        const safeSrcset = sanitizeSrcset(attribute.value, document.baseURI);
        if (!safeSrcset) element.removeAttribute(attribute.name);
        else if (safeSrcset !== attribute.value) element.setAttribute(attribute.name, safeSrcset);
        continue;
      }
      if (name === 'style' || localName === 'style') {
        const safeStyle = sanitizeCss(attribute.value, document.baseURI);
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
        element.removeAttribute(attribute.name);
        if (isStylesheet) element.remove();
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
              (reference) => defaultCssResourceResolver(reference, document.baseURI),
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
          const sectionPath = section?.url ?? section?.href;
          if (book.archive?.getText && sectionPath) {
            const sectionUrl = resolveArchiveUrl(sectionPath, '/');
            const stylesheetUrl = sectionUrl ? resolveArchiveUrl(href, sectionUrl.pathname) : null;
            if (!stylesheetUrl || !sectionUrl) return null;
            return isNestedImport
              ? resolveArchivedStylesheet(
                  book.archive,
                  stylesheetUrl.pathname,
                  archiveDirectoryOf(sectionUrl.pathname),
                  new Set([stylesheetUrl.pathname]),
                  context.depth ?? 0,
                  { baseURI: currentDocument.baseURI, isAborted: options?.isAborted },
                  context.budget,
                )
              : loadArchivedStylesheet(
                  book.archive,
                  stylesheetUrl.pathname,
                  archiveDirectoryOf(sectionUrl.pathname),
                  stylesheetCache,
                  { baseURI: currentDocument.baseURI, isAborted: options?.isAborted },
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

function collapseCfiRangeToStart(cfi: string): string {
  if (!cfi.startsWith('epubcfi(') || !cfi.endsWith(')') || !cfi.includes(',')) return cfi;
  const inner = cfi.slice(8, -1);
  const parts = inner.split(',');
  return parts.length === 3 ? `epubcfi(${parts[0]}${parts[1]})` : cfi;
}

function parseNumericCfiTokens(cfi: string): number[] | null {
  const collapsed = collapseCfiRangeToStart(cfi);
  if (!collapsed.startsWith('epubcfi(') || !collapsed.endsWith(')')) return null;
  const inner = collapsed.slice(8, -1);
  const [base, local = ''] = inner.split('!');
  if (!base) return null;
  const tokens: number[] = [];
  for (const part of [base, local]) {
    if (!part) continue;
    const [stepsPart = '', offsetPart] = part.split(':');
    for (const raw of stepsPart.split('/').filter(Boolean)) {
      const num = Number.parseInt(raw, 10);
      if (!Number.isFinite(num)) return null;
      tokens.push(num);
    }
    tokens.push(offsetPart !== undefined ? Number.parseInt(offsetPart, 10) || 0 : 0);
  }
  return tokens;
}

function compareFallbackCfi(a: string, b: string): number | null {
  const tokensA = parseNumericCfiTokens(a);
  const tokensB = parseNumericCfiTokens(b);
  if (!tokensA || !tokensB) return null;
  const len = Math.max(tokensA.length, tokensB.length);
  for (let i = 0; i < len; i += 1) {
    const va = tokensA[i] ?? 0;
    const vb = tokensB[i] ?? 0;
    if (va !== vb) return va < vb ? -1 : 1;
  }
  return 0;
}

function raceWithAbort<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work();
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  let pending: Promise<T>;
  try {
    pending = Promise.resolve(work());
  } catch (error) {
    return Promise.reject(error);
  }
  void pending.catch(() => {});
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([pending, abortPromise]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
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
  } | null = null;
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
    indexes: Map<string, number>;
    hrefs: Map<string, string>;
    spineHrefs: string[];
  } | null = null;
  private tocAnchorsCache: {
    source: readonly EpubTocItem[] | undefined;
    bySection: Map<string, string[]>;
  } | null = null;
  private locationGeneration = 0;
  private activeNavigationGeneration: number | null = null;
  private synchronousNavigationDepth = 0;
  private fontGeneration = 0;
  private turnSequence = 0;
  private dispatchedTurnSequence = 0;
  private resolvedTurnSequence = 0;
  private queuedReportTurnSequence = 0;
  private pageTurnTargetSequence = 0;
  private nextReportId = 0;
  private readonly inFlightTurnSequences: number[] = [];
  private readonly pendingReports: PendingReportEntry[] = [];
  private userNavigationStartCfi: string | null = null;
  private lastReportedUserCfi: string | null = null;
  private initialRestoreReportedCfi: string | null = null;
  private userNavigationOrigin: 'navigation' | 'search' = 'navigation';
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
  private displayOperationCount = 0;
  private internalDisplayDepth = 0;
  private executingRenditionDisplay: ActiveRenditionDisplay | null = null;
  private reportingLocationOwner: ActiveRenditionDisplay | null = null;
  private readonly pendingInternalDisplayCancels = new Set<() => void>();
  private readonly pendingPageTurnCancels = new Set<() => void>();
  private pendingAbortRestoreCfi: string | null = null;
  private inFlightDisplayCount = 0;
  private inFlightDisplayAbortOnResize = false;
  private viewAbortedDuringStageResize = false;
  private activeInitialDisplay = false;
  private activeDisplayAbort: AbortController | null = null;
  private standaloneAbortGeneration: number | null = null;
  private activeDisplayGeneration = 0;
  private activePageTurnGeneration = 0;
  private activeDisplayTarget: string | null = null;
  private activeDisplaySectionHref: string | null = null;
  private suppressAbortedReportLocation = false;
  private readonly abortedDisplayGuards = new Set<AbortedDisplayGuard>();
  private destroying = false;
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
  private readonly patchedQueueRenditions = new WeakSet<object>();
  private readonly contentLinkStates = new Map<Contents, ContentLinkState>();
  private storedHighlights: ReaderHighlightInput[] = [];
  private readonly reportedMissingHighlightIds = new Set<string>();
  private onHighlightResolution: ((resolution: ReaderHighlightResolution) => void) | null = null;
  private searchHighlight: { cfi: string; sectionIndex: number } | null = null;
  private activeSearchAbort: AbortController | null = null;
  private searchTaskChain: Promise<void> = Promise.resolve();
  private appliedThemeKey: string | null = null;

  private readonly activeViews = new Map<EpubHighlightView, ActiveHighlightViewState>();
  private readonly resizingViews = new Set<EpubHighlightView>();
  private readonly pendingSelectionCancels = new Set<() => void>();
  private readonly unloadedContents = new WeakSet<Contents>();
  private readonly contentsFrames = new WeakMap<Contents, Node>();
  private readonly savedLightInlineStyles = new Map<Document, Map<HTMLElement, string | null>>();
  private pointerGesture: { startX: number; startY: number; moved: boolean } | null = null;
  private lastContentScrollAt = 0;
  private illustrationGeneration = 0;
  private onIllustration:
    ((illustration: ReaderIllustration, opener: HTMLElement | null) => void) | null = null;

  private onLocation:
    | ((
        location: ReaderLocation,
        origin: ReaderLocationOrigin,
        returnTarget?: ReaderLinkReturnTarget,
      ) => void)
    | null = null;
  private onSelection: ((selection: ReaderSelection | null) => void) | undefined = undefined;

  private readonly handleContainerScroll = (): void => {
    const container = this.epubContainer;
    if (!container) return;
    if (this.isProgrammaticScrollAllowed()) {
      this.lockedScrollLeft = container.scrollLeft;
      this.lockedScrollTop = container.scrollTop;
      return;
    }
    this.restoreLockedScrollLeft(container);
  };

  constructor(private readonly bookUrl: string | ArrayBuffer) {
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
      spine?: {
        hooks?: {
          serialize?: {
            register?: (
              fn: (output: string, section: { output?: string; url?: string }) => void,
            ) => void;
          };
        };
      };
      resources?: EpubResourcesLike & { replacements?: () => Promise<unknown> };
    };
    if (typeof bookWithReplacements.replacements === 'function') {
      bookWithReplacements.replacements = async () => {
        if (this.destroyed || this.spineSanitizerError || !bookWithReplacements.resources) {
          return [];
        }
        bookWithReplacements.spine?.hooks?.serialize?.register?.((output, section) => {
          if (this.spineSanitizerError) {
            clearSpineSectionState(section);
            throw this.spineSanitizerError;
          }
          if (this.destroyed) {
            clearSpineSectionState(section);
            throw createAbortedSpineSanitizeError();
          }
          if (typeof bookWithReplacements.resources?.substitute !== 'function') {
            return;
          }
          section.output = bookWithReplacements.resources.substitute(output, section.url ?? '');
        });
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
          if (this.themeCss) this.applyThemeCssToDocument(document, this.themeCss);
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
            archived: book.archived,
            archive: book.archive,
            spine: { hooks: section.hooks },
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
    onIllustration?: (illustration: ReaderIllustration, opener: HTMLElement | null) => void,
    onContentFocusChange?: () => void,
    onHighlightResolution?: (resolution: ReaderHighlightResolution) => void,
  ): Promise<void> {
    try {
      this.assertSpineSanitizerReady();
      if (this.destroyed) return;
      this.onIllustration = onIllustration ?? null;
      this.onHighlightResolution = onHighlightResolution ?? null;
      this.viewportTarget = target;
      this.tapBoundsTarget = target.closest<HTMLElement>('.reader-shell') ?? target;
      const initialRect = target.getBoundingClientRect();
      const initialLayout = resolveReaderPaginationLayout(
        initialRect.width,
        initialRect.height,
        appearance,
      );
      const hasInitialBounds = initialLayout.stageWidth > 0 && initialLayout.stageHeight > 0;
      this.appliedStageSize = hasInitialBounds
        ? { width: initialLayout.stageWidth, height: initialLayout.stageHeight }
        : null;
      type RenditionRenderOptions = NonNullable<Parameters<typeof this.book.renderTo>[1]> & {
        gap?: number;
      };
      const renderOptions: RenditionRenderOptions = {
        width: hasInitialBounds ? initialLayout.stageWidth : '100%',
        height: hasInitialBounds ? initialLayout.stageHeight : '100%',
        gap: initialLayout.gap,
        minSpreadWidth: initialLayout.minSpreadWidth,
        manager: 'default',
        flow: 'paginated',
        spread: 'auto',
        resizeOnOrientationChange: typeof ResizeObserver === 'undefined',
        allowScriptedContent: false,
      };
      this.rendition = this.book.renderTo(target, renderOptions);
      this.installViewExpansion(this.rendition);
      this.observeViewport(target);
      this.bindEpubContainer();
      this.installRenditionHooks();
      this.startedListener = () => this.installRenditionHooks();
      this.rendition.on('started', this.startedListener);
    } catch (error) {
      this.destroy();
      throw error;
    }
    this.rendition.hooks.content.register((contents: Contents) => this.prepareContents(contents));
    if (!this.unloadedHookRegistered && this.rendition.hooks.unloaded?.register) {
      this.unloadedHookRegistered = true;
      this.rendition.hooks.unloaded.register((view: EpubHighlightView | undefined) => {
        this.disposeHighlightView(view);
      });
    }
    if (onSelection) {
      this.rendition.hooks.content.register((contents: Contents) => {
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
            const range = selection!.getRangeAt(0);
            const sectionIndex = (contents as unknown as { sectionIndex?: number }).sectionIndex;
            const href =
              typeof sectionIndex === 'number'
                ? this.getSpine().sections[sectionIndex]?.href
                : undefined;
            onSelection({
              cfi: contents.cfiFromRange(range),
              text,
              ...(href ? { href } : {}),
              ...extractSelectionContext(contents.document, range),
            });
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
      });
    }
    this.onLocation = onLocation;
    this.onSelection = onSelection;
    this.applyRelocation = (location, allowReflow = true) => {
      if (this.destroying || this.destroyed) return;
      const abortedGuard = this.findMatchingAbortedDisplayGuard(location);
      if (abortedGuard) {
        const restoreLocation = this.current ?? abortedGuard.preDisplayLocation;
        if (restoreLocation && this.rendition) {
          setWritableRenditionLocation(this.rendition, restoreLocation);
        }
        const restoreCfi = restoreLocation?.start.cfi ?? abortedGuard.preDisplayCfi;
        if (
          restoreCfi &&
          this.rendition &&
          !this.destroying &&
          !this.destroyed &&
          this.inFlightDisplayCount === 0 &&
          !this.hasPendingUserNavigation() &&
          location.start.cfi !== restoreCfi &&
          abortedGuard.restoredAtGeneration !== this.locationGeneration
        ) {
          abortedGuard.restoredAtGeneration = this.locationGeneration;
          this.preserveCfi(restoreCfi, this.locationGeneration, true);
        }
        return;
      }
      for (const item of [...this.abortedDisplayGuards]) {
        if (item.settled) this.abortedDisplayGuards.delete(item);
      }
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
      const pendingJump = this.pendingJumpOperation;
      if (pendingJump) {
        if (
          !this.isCurrentLocationOperation(pendingJump.generation) ||
          this.resizeRevision !== pendingJump.resizeRevision
        ) {
          this.pendingJumpOperation = null;
        } else if (this.matchesPendingJump(location, pendingJump)) {
          this.pendingJumpOperation = null;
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
          this.pendingAbortRestoreCfi = null;
          this.initialDisplayTarget = null;
          if (this.rendition && 'manager' in this.rendition) {
            (this.rendition as { location?: Location }).location = location;
          }
          this.syncViewportScrollAndLinks();
          this.reportLocation(location, origin, returnTarget);
          if (this.reflowPending && !this.hasPendingNavigation()) {
            this.reflowPending = false;
            if (allowReflow) {
              this.reflowAnchorCfi = location.start.cfi;
              this.preserveCfi(this.reflowAnchorCfi, this.locationGeneration);
            }
          }
          return;
        } else {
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
            return;
          }
          this.settledJumpLocation = null;
        } else if (
          this.current?.start.cfi === settledJump.cfi &&
          this.current.start.displayed.page === location.start.displayed.page &&
          this.current.start.displayed.total === location.start.displayed.total
        ) {
          return;
        }
      }

      const prevStart = this.current?.start ?? null;
      while (
        this.pendingReports[0] &&
        this.pendingReports[0].turnSequence === 0 &&
        this.pendingReports[0].generation < this.locationGeneration
      ) {
        this.pendingReports.shift();
      }
      const reportEntry = this.pendingReports.length > 0 ? this.pendingReports.shift()! : undefined;
      const matchedLink = this.matchPendingLinkRelocation(location);
      const hadPendingTurn = this.hasPendingTurnSequence();
      const hasDispatchedTurn =
        reportEntry !== undefined
          ? reportEntry.turnSequence > 0
          : this.dispatchedTurnSequence > this.resolvedTurnSequence;
      let origin: ReaderLocationOrigin = 'restore';
      let returnTarget: ReaderLinkReturnTarget | null = null;
      let isUserNavigation = false;

      if (matchedLink) {
        this.pendingLinkOperation = null;
        origin = 'link';
        returnTarget = matchedLink.returnTarget;
        this.illustrationGeneration += 1;
        if (matchedLink.startCfi !== location.start.cfi) {
          this.cancelPendingSelections();
          onSelection?.(null);
        }
      } else {
        const previousCfi =
          hadPendingTurn && hasDispatchedTurn
            ? (this.lastReportedUserCfi ?? this.userNavigationStartCfi ?? prevStart?.cfi ?? null)
            : (prevStart?.cfi ?? null);
        const moved = previousCfi ? previousCfi !== location.start.cfi : !this.reflowPending;
        const isInitialRestoreReport =
          reportEntry !== undefined && reportEntry.turnSequence === 0 && this.current === null;
        isUserNavigation =
          !isInFlightNavigationReflow &&
          hadPendingTurn &&
          hasDispatchedTurn &&
          moved &&
          !isInitialRestoreReport;
        if (
          isUserNavigation ||
          (prevStart !== null &&
            (prevStart.cfi !== location.start.cfi ||
              prevStart.index !== location.start.index ||
              prevStart.displayed.page !== location.start.displayed.page))
        ) {
          this.illustrationGeneration += 1;
        }
        if (isUserNavigation) {
          origin = this.userNavigationOrigin;
        }
        if (previousCfi !== location.start.cfi) {
          this.cancelPendingSelections();
          onSelection?.(null);
        }
      }

      this.current = location;
      this.pendingAbortRestoreCfi = null;
      this.initialDisplayTarget = null;
      if (this.rendition && 'manager' in this.rendition) {
        (this.rendition as { location?: Location }).location = location;
      }
      if (matchedLink) {
        if (reportEntry !== undefined && reportEntry.turnSequence > 0) {
          if (reportEntry.turnSequence > this.dispatchedTurnSequence) {
            this.dispatchedTurnSequence = reportEntry.turnSequence;
          }
          this.advanceResolvedTurnSequence(reportEntry.turnSequence);
        }
      } else if (isInFlightNavigationReflow) {
        if (hadPendingTurn) {
          this.userNavigationStartCfi = location.start.cfi;
        }
        if (
          reportEntry !== undefined &&
          reportEntry.turnSequence > 0 &&
          this.queuedReportTurnSequence === reportEntry.turnSequence
        ) {
          this.queuedReportTurnSequence = Math.max(
            this.resolvedTurnSequence,
            reportEntry.turnSequence - 1,
          );
        }
      } else {
        if (isUserNavigation) {
          this.lastReportedUserCfi = location.start.cfi;
        } else if (hadPendingTurn && !this.userNavigationStartCfi) {
          this.userNavigationStartCfi = location.start.cfi;
        }
        if (reportEntry !== undefined) {
          if (reportEntry.turnSequence > this.dispatchedTurnSequence) {
            this.dispatchedTurnSequence = reportEntry.turnSequence;
          }
          this.advanceResolvedTurnSequence(reportEntry.turnSequence);
        } else if (
          hadPendingTurn &&
          hasDispatchedTurn &&
          (!this.rendition || !this.patchedRenditions.has(this.rendition)) &&
          (isUserNavigation || !this.reflowPending) &&
          (isUserNavigation || this.activeNavigationGeneration === null)
        ) {
          this.advanceResolvedTurnSequence(
            Math.min(this.turnSequence, this.resolvedTurnSequence + 1),
          );
        }
      }
      this.syncScrollLock();
      this.flushPreReflowCaptures();
      this.syncVisibleColumnLinks();
      if (matchedLink) {
        this.focusLinkDestination(matchedLink);
      }
      const suppressDuplicateInitialRestore =
        !matchedLink &&
        reportEntry !== undefined &&
        reportEntry.turnSequence === 0 &&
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
      const resized =
        allowReflow && !this.hasPendingPageTurn() && this.flushPendingViewportResize();
      if (shouldAnchorReflow && (!resized || !this.rendition?.location?.start?.cfi)) {
        this.preserveCfi(location.start.cfi, this.locationGeneration);
      }
    };
    this.relocated = (location) => {
      this.applyRelocation?.(location, true);
    };
    this.rendition.on('relocated', this.relocated);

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
      if (
        this.inFlightDisplayCount > 0 &&
        this.inFlightDisplayAbortOnResize &&
        this.activeDisplayAbort !== null
      ) {
        this.abortInFlightDisplay();
        if (
          this.rendition &&
          this.current &&
          (this.rendition.location?.start?.cfi ?? null) !== this.current.start.cfi
        ) {
          setWritableRenditionLocation(this.rendition, this.current);
        }
      } else if (this.activeTargetOperations > 0 && this.rendition) {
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
        !this.current &&
        !this.rendition.location?.start?.cfi &&
        this.activeTargetOperations === 0 &&
        !this.activeInitialDisplay &&
        !this.hasPendingUserNavigation() &&
        this.initialDisplayTarget !== null
      ) {
        const fallbackTarget = this.initialDisplayTarget;
        void this.enqueueGuardedInternalDisplay(
          fallbackTarget || undefined,
          this.locationGeneration,
        ).catch(() => {});
      }
    };
    this.rendition.on('rendered', this.renderedListener);
    this.rendition.on('displayed', this.displayedListener);
    this.rendition.on('removed', this.removedListener);
    this.rendition.on('resized', this.resizedListener);
    const emitTapAtClientPoint = (clientX: number, clientY: number, contents?: Contents): void => {
      const boundsElement = this.tapBoundsTarget ?? target;
      const bounds = boundsElement.getBoundingClientRect();
      if (bounds.width <= 0) return;
      const xRatio = (clientX - bounds.left) / bounds.width;
      const yRatio = bounds.height > 0 ? (clientY - bounds.top) / bounds.height : 0;
      const zone = resolveReaderTapZone(xRatio, yRatio, this.readingDirection(contents));
      if (zone !== 'center') this.illustrationGeneration += 1;
      onTap(zone);
    };
    this.contentTouchStart = (event, contents) => {
      if (contents?.document) this.registerContentFocusAndLinks(contents);
      const touches = event.touches;
      if (!touches || touches.length !== 1) {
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
        gesture.aborted = true;
        this.suppressClickUntil = Date.now() + TOUCH_CLICK_SUPPRESS_MS;
        return;
      }
      if (this.hasNonCollapsedSelection(contents)) {
        gesture.aborted = true;
      }
      const point = this.getEventViewportPoint(touch, contents);
      if (!point) return;
      const travel = Math.hypot(point.x - gesture.startX, point.y - gesture.startY);
      if (travel > gesture.maxTravel) gesture.maxTravel = travel;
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
      if (!point || gesture.aborted || nonCollapsed || event.defaultPrevented) {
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
      const action = resolveReaderSwipeAction(
        deltaX,
        deltaY,
        Math.max(wallElapsed, eventElapsed),
        this.readingDirection(contents),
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
      if (media && this.onIllustration) {
        const frameElement = (contents.window?.frameElement as HTMLElement | null) ?? null;
        const active = activeElement();
        const opener =
          active && active !== document.body && active !== document.documentElement
            ? active
            : frameElement;
        void this.handleIllustrationTap(media, contents, opener);
        return;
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
    this.rendition.on('touchstart', this.contentTouchStart);
    this.rendition.on('touchmove', this.contentTouchMove);
    this.rendition.on('touchend', this.contentTouchEnd);
    this.rendition.on('mousedown', this.contentMouseDown);
    this.rendition.on('mousemove', this.contentMouseMove);
    this.rendition.on('mouseup', this.contentMouseUp);
    this.rendition.on('click', this.contentClick);
    if (onKeyboardNavigation || onContentFocusChange) {
      this.keyboardNavigation = onKeyboardNavigation ?? null;
      this.contentFocusChange = onContentFocusChange ?? null;
      this.rendition.hooks.content.register((contents: Contents) => {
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
      });
    }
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
      await Promise.race([
        this.restoreInitialPosition(cfi, serverXPath, serverPercentage, appearance),
        this.bookOpenFailed,
        this.spineSanitizerFailedPromise,
        this.destroyedPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Opening this EPUB timed out.')), 15000);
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
  ): Promise<void> {
    const rendition = this.rendition;
    if (!rendition) return;
    this.applyAppearance(appearance);
    const restoreGeneration = this.beginLocationOperation(false);
    await rendition.started;
    if (this.spineSanitizerError) throw this.spineSanitizerError;
    if (this.destroyed || !this.rendition) return;
    this.renditionStarted = true;
    this.assertSpineSanitizerReady();
    this.instrumentRenditionManager();
    this.installViewExpansion(rendition);
    this.installRenditionHooks();
    this.bindEpubContainer();
    if (!this.isCurrentLocationOperation(restoreGeneration)) return;
    this.applyPreDisplayStageSettings(this.appearance ?? appearance);
    let restored: boolean;
    this.activeTargetOperations += 1;
    try {
      restored = await this.restoreInitialLocation(
        cfi,
        serverXPath,
        serverPercentage,
        restoreGeneration,
      );
    } finally {
      this.activeTargetOperations = Math.max(0, this.activeTargetOperations - 1);
      if (this.activeTargetOperations === 0) this.flushPreReflowCaptures();
    }
    if (this.destroyed || !this.isCurrentLocationOperation(restoreGeneration)) return;
    if (!restored) {
      throw new Error('EPUB startup display did not complete.');
    }
    await this.finishInitialOpen(restoreGeneration);
  }

  private reportLocation(
    location: Location,
    origin: ReaderLocationOrigin,
    returnTarget: ReaderLinkReturnTarget | null = null,
  ): void {
    if (!this.onLocation) return;
    const start = location.start;
    const { sections, indexes, hrefs } = this.getSpine();
    const sectionCount = Math.max(1, sections.length);
    const matchedHref = indexes.has(start.href)
      ? start.href
      : (matchSpineHref(start.href, hrefs) ?? start.href);
    const sectionIndex = indexes.get(matchedHref) ?? 0;
    const divisor = this.activeSpreadDivisor(location);
    const pageCount = Math.max(1, Math.ceil(start.displayed.total / divisor));
    const pageIndex = this.pageIndex(start.displayed.page, pageCount, divisor);
    const sectionProgress = pageIndex / pageCount;
    const semanticPercentage = (sectionIndex + sectionProgress) / sectionCount;
    const passedAnchors = this.resolvePassedAnchors(location, matchedHref);
    const reported: ReaderLocation = {
      ...start,
      percentage: semanticPercentage,
      spineIndex: start.index,
      pageIndex,
      pageCount,
      xpath: this.cfiToXPath(start.cfi, start.index),
      direction: this.getDirection(),
      axis: this.getAxis(),
      ...(location.end?.index === start.index && location.end.cfi
        ? { endCfi: location.end.cfi }
        : {}),
      ...(passedAnchors !== undefined ? { passedAnchors } : {}),
    };
    if (returnTarget) {
      this.onLocation(reported, origin, returnTarget);
    } else {
      this.onLocation(reported, origin);
    }
  }

  getDirection(): ReaderDirection {
    const bookWithMeta = this.book as typeof this.book & {
      packaging?: { metadata?: { direction?: string | null } };
      package?: { metadata?: { direction?: string | null } };
    };
    const renditionWithSettings = this.rendition as
      | (Rendition & {
          settings?: { direction?: string | null };
          manager?: EpubManagerInternal;
        })
      | null;
    const raw =
      bookWithMeta.packaging?.metadata?.direction ??
      bookWithMeta.package?.metadata?.direction ??
      renditionWithSettings?.settings?.direction ??
      renditionWithSettings?.manager?.settings?.direction ??
      null;
    return typeof raw === 'string' && raw.trim().toLowerCase() === 'rtl' ? 'rtl' : 'ltr';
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

  async next(): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    await this.turnByDirection('next');
  }

  async previous(): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    await this.turnByDirection('previous');
  }

  readingDirection(contents?: Contents): ReaderReadingDirection {
    if (this.getDirection() === 'rtl') return 'rtl';
    const candidateContents = contents ?? this.getActiveContents()[0];
    const doc = candidateContents?.document;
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
    return 'ltr';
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

  updateHighlights(annotations: readonly ReaderHighlightInput[]): void {
    this.storedHighlights = annotations.map((annotation) => ({ ...annotation }));
    const activeIds = new Set(
      annotations
        .map((annotation) => annotation.id)
        .filter((id): id is string => typeof id === 'string'),
    );
    for (const id of [...this.reportedMissingHighlightIds]) {
      if (!activeIds.has(id)) this.reportedMissingHighlightIds.delete(id);
    }
    const hasHighlights = this.storedHighlights.length > 0 || this.searchHighlight !== null;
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

    this.collectActiveViews();
    for (const [view, state] of [...this.activeViews.entries()]) {
      if (!this.isViewAlive(view)) {
        this.disposeHighlightView(view);
        continue;
      }
      const candidates = this.getCandidateHighlightsForView(view, state);
      const nextSignature = buildHighlightCandidateSignature(candidates);
      const viewHasSearch =
        state.sectionIndex !== null && this.searchHighlight?.sectionIndex === state.sectionIndex;
      if (nextSignature !== state.candidateSignature) {
        this.syncViewHighlights(view, state, true);
      } else if (styleChanged && (candidates.length > 0 || viewHasSearch)) {
        this.syncViewHighlights(view, state, false);
      }
    }
    this.syncHighlightUnderlayStacking();
  }

  async displayAnnotation(
    annotation: ReaderHighlightInput,
    signal?: AbortSignal,
  ): Promise<ReaderAnnotationDisplayResult> {
    if (!this.rendition) return { status: 'missing' };
    return this.runAbortableDisplay(
      true,
      signal,
      async (op): Promise<ReaderAnnotationDisplayResult> => {
        const CfiClass = getEpubCfiConstructor(this.rendition);
        if (!CfiClass) return { status: 'missing' };

        const trackedBefore = Boolean(
          annotation.id && this.storedHighlights.some((item) => item.id === annotation.id),
        );
        const finalizeDisplay = (
          cfi: string,
          href: string,
          canRepair: boolean,
        ): ReaderAnnotationDisplayResult => {
          if (!canRepair) return { status: 'displayed', cfi, href };
          if (!trackedBefore) return { status: 'repaired', cfi, href };
          const current = this.storedHighlights.find((item) => item.id === annotation.id);
          if (!current) return { status: 'displayed', cfi, href };
          if (current.cfi === cfi && (!current.href || current.href === href)) {
            return { status: 'repaired', cfi, href };
          }
          const applied = this.recordRepairedHighlight(annotation.id, annotation.cfi, cfi, href);
          return { status: applied ? 'repaired' : 'displayed', cfi, href };
        };

        const parsed = parseRuntimeCfi(annotation.cfi, CfiClass);
        const primarySection =
          (annotation.href ? this.findSpineSectionByHref(annotation.href) : null) ??
          (parsed ? this.resolveSpineSectionForCfi(parsed) : null);

        if (primarySection) {
          const outcome = await this.resolveAnnotationInSection(
            annotation,
            parsed,
            primarySection,
            CfiClass,
            op.isAborted,
          );
          if (op.isAborted()) return { status: 'aborted' };
          if (outcome) {
            try {
              await this.awaitRenditionDisplay(outcome.cfi, op.signal, op.generation);
              if (op.isAborted()) return { status: 'aborted' };
              return finalizeDisplay(outcome.cfi, primarySection.href, outcome.repaired);
            } catch (error) {
              return op.isAborted() || isAbortedViewDisplayError(error)
                ? { status: 'aborted' }
                : { status: 'missing' };
            }
          }
        }

        if (annotation.excerpt && normalizeWhitespace(annotation.excerpt)) {
          const crossChapter = await this.findCrossChapterAnnotation(
            annotation,
            primarySection,
            CfiClass,
            op.isAborted,
          );
          if (op.isAborted()) return { status: 'aborted' };
          if (crossChapter) {
            const canPersistRepair = annotation.excerpt.length < MAX_STORED_EXCERPT_LENGTH;
            try {
              await this.awaitRenditionDisplay(crossChapter.cfi, op.signal, op.generation);
              if (op.isAborted()) {
                crossChapter.unloadAfterFailure();
                return { status: 'aborted' };
              }
              return finalizeDisplay(crossChapter.cfi, crossChapter.section.href, canPersistRepair);
            } catch (error) {
              crossChapter.unloadAfterFailure();
              return op.isAborted() || isAbortedViewDisplayError(error)
                ? { status: 'aborted' }
                : { status: 'missing' };
            }
          }
        }

        return op.isAborted() ? { status: 'aborted' } : { status: 'missing' };
      },
      () => ({ status: 'aborted' }),
    );
  }

  setSearchHighlight(cfi: string | null): void {
    const trimmed = cfi?.trim() ?? '';
    const nextSectionIndex = trimmed ? parseCfiSpineIndex(trimmed) : null;
    const next =
      trimmed && nextSectionIndex !== null
        ? { cfi: trimmed, sectionIndex: nextSectionIndex }
        : null;
    const previous = this.searchHighlight;
    if (previous?.cfi === next?.cfi && previous?.sectionIndex === next?.sectionIndex) {
      return;
    }

    const changedSections = new Set<number>();
    if (previous) changedSections.add(previous.sectionIndex);
    if (next) changedSections.add(next.sectionIndex);
    this.searchHighlight = next;
    if (this.storedHighlights.length === 0 && next === null) {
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
    section.unload();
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

    const previous = this.searchTaskChain;
    let releaseChain!: () => void;
    this.searchTaskChain = new Promise<void>((resolve) => {
      releaseChain = resolve;
    });

    return (async () => {
      try {
        await previous;
        if (taskController.signal.aborted || this.destroyed) {
          throw new DOMException('Aborted', 'AbortError');
        }
        return await task(taskController.signal);
      } finally {
        externalSignal?.removeEventListener('abort', forwardAbort);
        if (this.activeSearchAbort === taskController) {
          this.activeSearchAbort = null;
        }
        releaseChain();
      }
    })();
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
      const { sections } = this.getSpine();
      const totalChapters = sections.length;
      if (totalChapters === 0) {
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
      const rawPivotMatches = await this.scanSpineSectionMatches(
        pivotSection,
        normalizedQuery,
        request,
        taskSignal,
        Number.POSITIVE_INFINITY,
      );
      scannedChapters += 1;
      const orderedPivotMatches = sortChapterSearchMatches(rawPivotMatches);

      const initialCandidate = selectChapterStepMatch(
        orderedPivotMatches,
        pivotBelongsToStart ? pivotCfi : null,
        direction,
        inclusive,
      );
      if (initialCandidate) {
        return {
          match: initialCandidate.match,
          wrapped: false,
          chapterMatchIndex: initialCandidate.index,
          chapterMatchCount: orderedPivotMatches.length,
          scannedChapters,
          totalChapters,
        };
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
        const rawMatches = await this.scanSpineSectionMatches(
          section,
          normalizedQuery,
          request,
          taskSignal,
          Number.POSITIVE_INFINITY,
        );
        scannedChapters += 1;
        if (rawMatches.length === 0) continue;
        const orderedMatches = sortChapterSearchMatches(rawMatches);
        const chosenIndex = direction === 'next' ? 0 : orderedMatches.length - 1;
        return {
          match: orderedMatches[chosenIndex]!,
          wrapped,
          chapterMatchIndex: chosenIndex,
          chapterMatchCount: orderedMatches.length,
          scannedChapters,
          totalChapters,
        };
      }

      if (orderedPivotMatches.length > 0) {
        const wrappedIndex = direction === 'next' ? 0 : orderedPivotMatches.length - 1;
        return {
          match: orderedPivotMatches[wrappedIndex]!,
          wrapped: true,
          chapterMatchIndex: wrappedIndex,
          chapterMatchCount: orderedPivotMatches.length,
          scannedChapters,
          totalChapters,
        };
      }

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

  async display(
    href: string,
    originOrSignal?: 'navigation' | 'search' | AbortSignal,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.rendition) throw new Error('Reader is not open.');
    const resolvedOrigin: 'navigation' | 'search' =
      typeof originOrSignal === 'string' ? originOrSignal : 'navigation';
    const resolvedSignal: AbortSignal | undefined =
      typeof originOrSignal === 'object' && originOrSignal !== null ? originOrSignal : signal;
    const target = this.resolveDisplayTarget(href);
    if (resolvedSignal !== undefined) {
      await this.runAbortableDisplay(
        true,
        resolvedSignal,
        async (op) => {
          await this.awaitRenditionDisplay(target, op.signal, op.generation);
          return true;
        },
        () => false,
        resolvedOrigin,
      );
      return;
    }
    await this.navigateToTarget(target, true, resolvedOrigin);
  }

  async displayHrefStatus(
    href: string,
    signal?: AbortSignal,
    origin: 'navigation' | 'search' = 'navigation',
  ): Promise<ReaderCfiDisplayStatus> {
    if (!this.rendition) return 'missing';
    return this.runAbortableDisplay(
      true,
      signal,
      async (op): Promise<ReaderCfiDisplayStatus> => {
        const section = this.findSpineSectionByHref(href);
        if (!section) return 'missing';
        let target = section.href;
        const fragment = href.includes('#') ? href.slice(href.indexOf('#') + 1).trim() : '';
        if (fragment) {
          const loaded = await this.loadSectionDocument(section);
          if (op.isAborted()) {
            loaded?.unloadAfterFailure();
            return 'aborted';
          }
          if (loaded?.document.getElementById(fragment)) {
            target = `${section.href}#${fragment}`;
          } else {
            loaded?.unloadAfterFailure();
          }
        }
        try {
          await this.awaitRenditionDisplay(target, op.signal, op.generation);
          return op.isAborted() ? 'aborted' : 'displayed';
        } catch (error) {
          if (this.spineSanitizerError) throw this.spineSanitizerError;
          return op.isAborted() || isAbortedViewDisplayError(error) ? 'aborted' : 'missing';
        }
      },
      () => 'aborted',
      origin,
    );
  }

  async displayHref(
    href: string,
    signal?: AbortSignal,
    origin: 'navigation' | 'search' = 'navigation',
  ): Promise<boolean> {
    return (await this.displayHrefStatus(href, signal, origin)) === 'displayed';
  }

  async displayCfiStatus(
    cfi: string,
    fallbackHref?: string,
    signal?: AbortSignal,
    origin: 'navigation' | 'search' = 'navigation',
  ): Promise<ReaderCfiDisplayStatus> {
    if (!this.rendition) return 'missing';
    return this.runAbortableDisplay(
      true,
      signal,
      async (op): Promise<ReaderCfiDisplayStatus> => {
        const resolvedOrPromise = this.resolveValidCfi(cfi, fallbackHref, op.isAborted);
        const resolvedCfi =
          typeof resolvedOrPromise === 'string' || resolvedOrPromise === null
            ? resolvedOrPromise
            : await resolvedOrPromise;
        if (op.isAborted()) return 'aborted';
        if (!resolvedCfi || !this.rendition) return 'missing';
        try {
          await this.awaitRenditionDisplay(resolvedCfi, op.signal, op.generation);
          return op.isAborted() ? 'aborted' : 'displayed';
        } catch (error) {
          if (this.spineSanitizerError) throw this.spineSanitizerError;
          return op.isAborted() || isAbortedViewDisplayError(error) ? 'aborted' : 'missing';
        }
      },
      () => 'aborted',
      origin,
    );
  }

  async displayCfi(
    cfi: string,
    fallbackHrefOrOrigin?: string,
    signal?: AbortSignal,
    origin?: 'navigation' | 'search',
  ): Promise<boolean> {
    if (!this.rendition) return false;
    const isLegacyOriginArg =
      (fallbackHrefOrOrigin === 'navigation' || fallbackHrefOrOrigin === 'search') &&
      origin === undefined &&
      signal === undefined;
    const resolvedOrigin: 'navigation' | 'search' = isLegacyOriginArg
      ? fallbackHrefOrOrigin
      : (origin ?? 'navigation');
    const fallbackHref = isLegacyOriginArg ? undefined : fallbackHrefOrOrigin;
    if (fallbackHref !== undefined || signal !== undefined) {
      return (
        (await this.displayCfiStatus(cfi, fallbackHref, signal, resolvedOrigin)) === 'displayed'
      );
    }
    return this.navigateToValidatedCfi(cfi, resolvedOrigin);
  }

  async displayPercentageLocationStatus(
    percentage: number,
    signal?: AbortSignal,
    origin: 'navigation' | 'search' = 'navigation',
  ): Promise<ReaderCfiDisplayStatus> {
    if (!this.rendition || !Number.isFinite(percentage) || percentage < 0) return 'missing';
    return this.runAbortableDisplay(
      true,
      signal,
      async (op): Promise<ReaderCfiDisplayStatus> => {
        const { sections } = this.getSpine();
        if (!sections.length) return 'missing';
        const position = Math.max(0, Math.min(0.999, percentage));
        const section = sections[Math.floor(position * sections.length)];
        if (!section) return 'missing';
        try {
          await this.awaitRenditionDisplay(section.href, op.signal, op.generation);
          return op.isAborted() ? 'aborted' : 'displayed';
        } catch (error) {
          if (this.spineSanitizerError) throw this.spineSanitizerError;
          return op.isAborted() || isAbortedViewDisplayError(error) ? 'aborted' : 'missing';
        }
      },
      () => 'aborted',
      origin,
    );
  }

  async displayPercentageLocation(
    percentage: number,
    signal?: AbortSignal,
    origin: 'navigation' | 'search' = 'navigation',
  ): Promise<boolean> {
    return (await this.displayPercentageLocationStatus(percentage, signal, origin)) === 'displayed';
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

  displayServerLocationStatus(
    xpath: string,
    signal?: AbortSignal,
  ): Promise<ReaderCfiDisplayStatus> {
    return this.runAbortableDisplay(
      false,
      signal,
      async (op) => {
        const status = await this.displayXPathStatus(xpath, op.generation, op.signal);
        if (status === 'displayed') this.syncImmediateRestoreLocation(op.generation);
        return status;
      },
      () => 'aborted',
    );
  }

  displayServerLocation(xpath: string, signal?: AbortSignal): Promise<boolean> {
    if (signal !== undefined) {
      return this.displayServerLocationStatus(xpath, signal).then(
        (status) => status === 'displayed',
      );
    }
    const priorLocation = this.snapshotTargetLocation();
    const generation = this.beginLocationOperation(false);
    return this.runTargetOperation(generation, priorLocation, true, async () => {
      const restored = await this.displayXPath(xpath, generation);
      if (restored) this.syncImmediateRestoreLocation(generation);
      return restored;
    });
  }

  displayServerPercentageStatus(
    percentage: number,
    signal?: AbortSignal,
  ): Promise<ReaderCfiDisplayStatus> {
    return this.runAbortableDisplay(
      false,
      signal,
      async (op) => {
        const status = await this.displayPercentageStatus(percentage, op.generation, op.signal);
        if (status === 'displayed') this.syncImmediateRestoreLocation(op.generation);
        return status;
      },
      () => 'aborted',
    );
  }

  displayServerPercentage(percentage: number, signal?: AbortSignal): Promise<boolean> {
    if (signal !== undefined) {
      return this.displayServerPercentageStatus(percentage, signal).then(
        (status) => status === 'displayed',
      );
    }
    const priorLocation = this.snapshotTargetLocation();
    const generation = this.beginLocationOperation(false);
    return this.runTargetOperation(generation, priorLocation, true, async () => {
      const restored = await this.displayPercentage(percentage, generation);
      if (restored) this.syncImmediateRestoreLocation(generation);
      return restored;
    });
  }

  async jumpToPercentage(percentage: number): Promise<boolean> {
    if (!this.rendition || !Number.isFinite(percentage)) return false;
    const inheritedReturnTarget =
      this.pendingJumpOperation?.origin === 'jump'
        ? this.pendingJumpOperation.returnTarget
        : (this.activeJump?.returnTarget ?? null);
    const start =
      this.readCurrentRenditionLocation()?.start ??
      this.current?.start ??
      this.rendition.location?.start ??
      null;
    const jumpTarget =
      inheritedReturnTarget ?? (start ? { cfi: start.cfi, href: start.href } : null);
    const generation = this.beginLocationOperation(false);
    try {
      return await this.displayPercentage(percentage, generation, jumpTarget);
    } finally {
      this.clearActiveJump(generation);
      this.flushPendingViewportResize();
    }
  }

  async jumpToPage(pageNumber: number): Promise<boolean> {
    if (!this.rendition || !Number.isFinite(pageNumber) || pageNumber < 1) return false;
    const inheritedReturnTarget =
      this.pendingJumpOperation?.origin === 'jump'
        ? this.pendingJumpOperation.returnTarget
        : (this.activeJump?.returnTarget ?? null);
    const start =
      this.readCurrentRenditionLocation()?.start ??
      this.current?.start ??
      this.rendition.location?.start ??
      null;
    const jumpTarget =
      inheritedReturnTarget ?? (start ? { cfi: start.cfi, href: start.href } : null);
    const generation = this.beginLocationOperation(false);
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
      this.hasPendingTurnSequence() ||
      this.pendingLinkOperation !== null ||
      this.activeJump?.suppressIntermediate === true ||
      this.pendingJumpOperation?.origin === 'jump'
    );
  }

  applyAppearance(value: Appearance): void {
    const previous = this.appearance;
    this.appearance = { ...value };
    const rendition = this.rendition;
    if (!rendition) return;
    const palette = this.resolvePalette(value.mode);
    const nextThemeKey = JSON.stringify({
      mode: value.mode,
      background: palette.background,
      text: palette.text,
      link: palette.link,
      selection: palette.selection,
      focusOuter: palette.focusOuter,
      focusInner: palette.focusInner,
      calloutTint: palette.calloutTint,
      highlight: palette.highlight,
      searchHighlight: palette.searchHighlight,
    });

    const layoutChanged =
      previous !== null &&
      (previous.fontFamily !== value.fontFamily ||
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
    const nextCss = this.buildThemeCss(value, palette);
    const nextHighlightStyleKey = JSON.stringify({
      highlight: palette.highlight,
      searchHighlight: palette.searchHighlight,
    });
    const hasHighlights =
      this.storedHighlights.length > 0 ||
      this.searchHighlight !== null ||
      [...this.activeViews.values()].some((state) => state.overlay !== null);
    const highlightsNeedUpdate =
      previous !== null &&
      hasHighlights &&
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
      this.viewportTarget.style.colorScheme = value.mode;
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
    if (!this.hasPendingTurnSequence() || !this.rendition || !this.applyRelocation) return;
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
    const compareCfi =
      this.lastReportedUserCfi ?? this.userNavigationStartCfi ?? this.current?.start.cfi ?? null;
    const moved = compareCfi ? compareCfi !== located.start.cfi : !this.reflowPending;
    if (!moved) return;
    try {
      this.pendingReports.length = 0;
      this.inFlightTurnSequences.length = 0;
      this.dispatchedTurnSequence = this.turnSequence;
      this.queuedReportTurnSequence = this.turnSequence;
      this.pendingReports.push({
        id: ++this.nextReportId,
        turnSequence: this.turnSequence,
        generation: this.locationGeneration,
      });
      this.applyRelocation(located, allowReflow);
    } catch {
      // Ignore flush errors when tearing down an incomplete rendition.
    }
  }

  destroy(): void {
    if (!this.destroyed) {
      this.flushPendingNavigation(false);
    }
    this.destroying = true;
    this.destroyed = true;
    this.detachBookOpenError();
    this.activeSearchAbort?.abort();
    this.activeSearchAbort = null;
    this.resolveDestroyed?.();
    (
      this.rendition as unknown as { starting?: { resolve?: () => void } } | null
    )?.starting?.resolve?.();
    this.abortInFlightDisplay();
    this.activeNavigationGeneration = null;
    this.synchronousNavigationDepth = 0;
    this.fontGeneration += 1;
    this.activeReflowTokens.clear();
    this.pendingPreReflowCaptures.clear();
    this.reflowAnchorCfi = null;
    this.renditionStarted = false;
    this.pendingLayoutSync = false;
    this.handlingResizedEvent = false;
    this.pendingStageRecoveryPromise = null;
    this.illustrationGeneration += 1;
    this.dispatchedTurnSequence = this.turnSequence;
    this.resolvedTurnSequence = this.turnSequence;
    this.queuedReportTurnSequence = this.turnSequence;
    this.pageTurnTargetSequence = this.turnSequence;
    this.inFlightTurnSequences.length = 0;
    this.pendingReports.length = 0;
    this.appliedLayoutState = null;
    this.invalidateTextNodeCache();
    this.pointerGesture = null;
    this.lastContentScrollAt = 0;
    this.onIllustration = null;
    this.pendingPreviousRetry = null;
    this.activeTurn = null;
    this.activeJump = null;
    this.pendingJumpOperation = null;
    this.settledJumpLocation = null;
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
    this.layoutGeneration = 0;
    if (this.tapBoundsTarget && this.viewportClick) {
      this.tapBoundsTarget.removeEventListener('click', this.viewportClick);
    }
    this.tapBoundsTarget = null;
    this.viewportClick = null;
    for (const doc of [...this.savedLightInlineStyles.keys()]) {
      this.restoreLightPublisherSurfaces(doc);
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
    if (this.rendition && this.contentTouchStart)
      this.rendition.off('touchstart', this.contentTouchStart);
    if (this.rendition && this.contentTouchMove)
      this.rendition.off('touchmove', this.contentTouchMove);
    if (this.rendition && this.contentTouchEnd)
      this.rendition.off('touchend', this.contentTouchEnd);
    if (this.rendition && this.contentMouseDown)
      this.rendition.off('mousedown', this.contentMouseDown);
    if (this.rendition && this.contentMouseMove)
      this.rendition.off('mousemove', this.contentMouseMove);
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
    this.pendingSelectionCancels.clear();
    try {
      this.rendition?.destroy();
    } catch {
      const partialRendition = this.rendition as { book?: unknown } | null;
      if (partialRendition) partialRendition.book = undefined;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.viewportSize = null;
    this.appliedStageSize = null;
    this.pendingManagerResize = null;
    this.viewportTarget = null;
    this.lockedScrollLeft = 0;
    this.lockedScrollTop = 0;
    this.displayOperationCount = 0;
    this.internalDisplayDepth = 0;
    this.executingRenditionDisplay = null;
    this.reportingLocationOwner = null;
    this.pendingInternalDisplayCancels.clear();
    this.pendingPageTurnCancels.clear();
    this.pendingAbortRestoreCfi = null;
    this.inFlightDisplayCount = 0;
    this.inFlightDisplayAbortOnResize = false;
    this.viewAbortedDuringStageResize = false;
    this.activeInitialDisplay = false;
    this.standaloneAbortGeneration = null;
    this.activeDisplayGeneration = 0;
    this.activePageTurnGeneration = 0;
    this.activeDisplayTarget = null;
    this.activeDisplaySectionHref = null;
    this.suppressAbortedReportLocation = false;
    this.abortedDisplayGuards.clear();
    this.enqueuingAwaitedDisplay = false;
    this.currentDisplayOwnedBySession = null;
    this.resizeRevision = 0;
    this.activeTargetOperations = 0;
    this.initialDisplayTarget = null;
    this.aligningFocusTarget = null;
    this.unloadedHookRegistered = false;
    this.rendition = null;
    this.destroying = false;
    this.startedListener = null;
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
    this.onHighlightResolution = null;
    this.onSelection = undefined;
    this.current = null;
    this.initialRestoreReportedCfi = null;
    this.resetUserNavigationMetadata();
    this.pendingLinkOperation = null;
    this.inResizeExecution = false;
    this.activeJump = null;
    this.pendingJumpOperation = null;
    this.settledJumpLocation = null;
    this.appearance = null;
    this.themeCss = '';
    this.appliedThemeKey = null;
    this.paletteCache.clear();
    this.highlightStyleKey = null;
    this.storedHighlights = [];
    this.reportedMissingHighlightIds.clear();
    this.searchHighlight = null;
    this.reflowPending = false;
    this.reflowAnchorCfi = null;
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
    section?: { index?: number; href?: string },
  ): ActiveHighlightViewState {
    const sectionIndex = this.resolveViewSectionIndex(view, section);
    const sectionHref = section?.href ?? view.section?.href ?? '';
    const contents = (view.contents as unknown as Contents | undefined) ?? null;
    if (contents) {
      this.unloadedContents.delete(contents);
      const frame = contents.window?.frameElement as Node | null | undefined;
      if (frame) this.contentsFrames.set(contents, frame);
    }
    const existing = this.activeViews.get(view);
    if (existing) {
      if (sectionIndex !== null) existing.sectionIndex = sectionIndex;
      if (sectionHref) existing.sectionHref = sectionHref;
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
      sectionHref,
      candidateSignature: '',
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
    section: { index?: number; href?: string } | undefined,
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
    if (
      doc &&
      !this.savedLightInlineStyles.has(doc) &&
      (this.appearance?.mode ?? 'light') === 'light' &&
      this.appearance?.publisherStyles !== false
    ) {
      this.syncLightPublisherSurfaces(doc, this.resolvePalette('light'));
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

  private syncViewHighlights(
    view: EpubHighlightView,
    state: ActiveHighlightViewState,
    checkResize: boolean,
  ): void {
    if (!view.element || !view.contents) {
      state.overlay?.remove();
      state.overlay = null;
      state.candidateSignature = '';
      return;
    }
    const candidates = this.getCandidateHighlightsForView(view, state);
    const activeSearchCfi =
      state.sectionIndex !== null && this.searchHighlight?.sectionIndex === state.sectionIndex
        ? this.searchHighlight.cfi
        : null;
    if (candidates.length === 0 && activeSearchCfi === null) {
      state.overlay?.remove();
      state.overlay = null;
      state.candidateSignature = '';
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
    const { resolvedCfis, repaired, newlyMissingIds } =
      candidates.length > 0
        ? this.resolveViewHighlightCfis(view, state, candidates)
        : { resolvedCfis: [], repaired: [], newlyMissingIds: [] };
    this.renderViewHighlights(view, state, resolvedCfis, activeSearchCfi);
    const appliedRepairs = repaired.filter((entry) => {
      const current = this.storedHighlights.find((item) => item.id === entry.id);
      return Boolean(
        current && this.recordRepairedHighlight(entry.id, current.cfi, entry.cfi, entry.href),
      );
    });
    state.candidateSignature = buildHighlightCandidateSignature(
      this.getCandidateHighlightsForView(view, state),
    );
    if ((appliedRepairs.length > 0 || newlyMissingIds.length > 0) && this.onHighlightResolution) {
      this.onHighlightResolution({ repaired: appliedRepairs, missingIds: newlyMissingIds });
    }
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
  }

  private async prepareContents(contents: Contents): Promise<void> {
    const readiness = this.getContentReadiness(contents);
    const frame = contents.window?.frameElement as Node | null | undefined;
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
      this.refreshViewForContents(contents);
      this.registerContentFocusAndLinks(contents);
      this.clearDefaultLinkHandlers(contents);
      await this.applyFontsToDocumentBeforeDisplay(contents);
      if (!this.isContentsAlive(contents)) return;
      if (!readiness.awaitingExpansion) {
        this.syncContentsVisibleColumnLinks(contents);
        this.syncVisibleColumnLinks();
      }
      if (this.storedHighlights.length > 0 || this.searchHighlight !== null) {
        this.collectActiveViews();
        for (const [view, state] of [...this.activeViews.entries()]) {
          if (state.contents === contents && this.isViewAlive(view)) {
            this.syncViewHighlights(view, state, false);
          }
        }
      }
    } finally {
      readiness.resolve();
    }
  }

  private clearDefaultLinkHandlers(contents: Contents): void {
    const state = this.getOrCreateContentLinkState(contents);
    if (!state) return;
    for (let i = 0; i < state.links.length; i += 1) {
      const link = state.links[i]!;
      if ('onclick' in link) {
        link.onclick = null;
      }
    }
  }

  private async harden(contents: Contents): Promise<void> {
    if (this.destroyed) return;
    const doc = contents.document;
    if (!doc) return;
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
      );
      if (this.destroyed || !this.isContentsAlive(contents)) return;
      this.sanitizedDocuments.add(doc);
    }
    if (this.themeCss) {
      this.applyThemeCssToDocument(doc, this.themeCss);
    }
    const publisherStyles = this.appearance?.publisherStyles !== false;
    this.restoreLightPublisherSurfaces(doc);
    this.syncPublisherStyles(doc, publisherStyles);
    if ((this.appearance?.mode ?? 'light') === 'light' && publisherStyles) {
      this.syncLightPublisherSurfaces(doc, this.resolvePalette('light'));
    }
    syncDocumentWritingMode(doc);
    if (!publisherStyles) {
      (contents as unknown as { expand?: () => void }).expand?.();
    }
  }

  private async loadArchiveStylesheet(url: URL): Promise<string | null> {
    if (url.protocol !== 'blob:') return null;
    const book = this.book as typeof this.book & {
      archive?: { getText?: (path: string) => Promise<string> | undefined };
      resources?: {
        urls?: string[];
        replacementUrls?: string[];
        substitute?: (content: string, path?: string) => string;
      };
      resolve?: (path: string, absolute?: boolean) => string;
    };
    const urls = book.resources?.urls;
    const replacements = book.resources?.replacementUrls;
    if (!urls || !replacements || typeof book.archive?.getText !== 'function') return null;
    const index = replacements.indexOf(url.href);
    const assetHref = index >= 0 ? urls[index] : undefined;
    if (!assetHref) return null;
    const archivePath =
      typeof book.resolve === 'function' ? book.resolve(assetHref, false) : assetHref;
    try {
      const raw = await book.archive.getText(archivePath);
      if (typeof raw !== 'string') return null;
      const substituted =
        typeof book.resources?.substitute === 'function'
          ? book.resources.substitute(raw, archivePath)
          : raw;
      return sanitizeCss(substituted);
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
        if (
          this.themeCss &&
          contents?.document &&
          !contents.document.getElementById(TURNLEAF_STYLE_ID)
        ) {
          this.applyThemeCssToDocument(contents.document, this.themeCss);
        }
        this.wrapContentsColumns(contents);
        const mode = syncDocumentWritingMode(contents?.document);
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
    manager.views.forEach((view) => {
      if (
        view?.contents !== contents ||
        view.displayed === false ||
        this.viewLiveness.get(view)?.() === false
      ) {
        return;
      }
      if (isVerticalWritingMode(mode) && view.settings?.axis !== 'vertical') {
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
      const runPatchedDisplay = async (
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
      manager.display = (section: { href?: string; index?: number }, target?: string | number) => {
        const activeOp = this.executingRenditionDisplay;
        const outerPromise = runPatchedDisplay(section, target);
        if (activeOp) {
          activeOp.managerPromises.push(outerPromise);
          outerPromise.then(
            () => {
              if (activeOp.shouldSuppressReportLocation()) {
                this.suppressAbortedReportLocation = true;
                queueMicrotask(() => {
                  this.suppressAbortedReportLocation = false;
                });
                return;
              }
              this.reportingLocationOwner = activeOp;
              queueMicrotask(() => {
                if (this.reportingLocationOwner === activeOp) {
                  this.reportingLocationOwner = null;
                }
              });
            },
            () => {},
          );
        }
        return outerPromise;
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

    const buildManifestAssetLookup = (
      resolveHref: (path: string) => string,
    ):
      { lookup: (archivePathname: string) => string | undefined; cacheKey: string } | undefined => {
      if (!Array.isArray(resources.urls) || !Array.isArray(resources.replacementUrls)) {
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
          const normalized = resolveArchiveUrl(resolved, '/');
          if (normalized) map.set(normalized.pathname, replacement);
        } catch {
          // Ignore malformed manifest entries.
        }
      });
      const entries = [...map.entries()];
      return {
        lookup: (pathname: string) => map.get(pathname),
        cacheKey: JSON.stringify(entries),
      };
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
          const manifestAssets = buildManifestAssetLookup(resolveHref);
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
      if (typeof resources.substitute !== 'function') return null;
      const substituteFn = resources.substitute.bind(resources);
      try {
        return await rememberCachedStylesheet(
          `resource:${absolute}`,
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
            const substituted = substituteFn(rawText, absolute);
            return sanitizePlainOrTokenizedCss(substituted, baseOrigin(), (reference) =>
              defaultCssResourceResolver(reference, baseOrigin()),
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
    document.querySelectorAll<HTMLElement>('style, link').forEach((node) => {
      const isAuthorStyle =
        node.localName.toLowerCase() === 'style'
          ? !node.id.startsWith(EPUBJS_THEME_STYLE_PREFIX) && !node.hasAttribute(FONT_STYLE_ATTR)
          : isStylesheetLink(node);
      if (!isAuthorStyle) return;
      (node as HTMLStyleElement | HTMLLinkElement).disabled = !enabled;
      if (!enabled) {
        if (!this.authorStyleMedia.has(node)) {
          this.authorStyleMedia.set(node, node.getAttribute('media'));
        }
        node.setAttribute('media', 'not all');
      } else if (this.authorStyleMedia.has(node)) {
        const previousMedia = this.authorStyleMedia.get(node) ?? null;
        if (previousMedia === null) node.removeAttribute('media');
        else node.setAttribute('media', previousMedia);
        this.authorStyleMedia.delete(node);
      }
    });

    document.body?.querySelectorAll<HTMLElement>('*').forEach((element) => {
      if (!enabled) {
        const inlineStyle = element.getAttribute('style');
        if (inlineStyle !== null) {
          this.authorInlineStyles.set(element, inlineStyle);
          element.removeAttribute('style');
        }
      } else if (!element.hasAttribute('style')) {
        const savedStyle = this.authorInlineStyles.get(element);
        if (savedStyle !== undefined) element.setAttribute('style', savedStyle);
      }
    });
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

  private restoreLightPublisherSurfaces(document: Document | null | undefined): void {
    if (!document) return;
    const savedStyles = this.savedLightInlineStyles.get(document);
    if (!savedStyles) return;
    this.savedLightInlineStyles.delete(document);
    for (const [element, style] of savedStyles) {
      if (style === null) element.removeAttribute('style');
      else element.setAttribute('style', style);
    }
  }

  private syncLightPublisherSurfaces(document: Document, palette: ResolvedReaderPalette): void {
    const win = document.defaultView;
    const body = document.body;
    if (!win || !body?.querySelectorAll) return;

    const pageBg = parseCssColor(palette.background) ?? [255, 255, 255];
    const highlightFill = parseCssColor(palette.highlight.fill) ?? pageBg;
    const highlightOpacity = Number.parseFloat(palette.highlight['fill-opacity']) || 0.2;
    const highlightPage = blendRgb(highlightFill, pageBg, highlightOpacity);

    type SurfaceState = { bg: RgbColor; hl: RgbColor; alpha: number };
    const rootState: SurfaceState = { bg: pageBg, hl: highlightPage, alpha: 0 };
    const surfaceStates = new WeakMap<Element, SurfaceState>();
    surfaceStates.set(body, rootState);

    const savedStyles = new Map<HTMLElement, string | null>();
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
          parsedFg.alpha < 1 ? blendRgb(parsedFg.rgb, nextState.bg, parsedFg.alpha) : parsedFg.rgb;
        const fgOnHl =
          parsedFg.alpha < 1 ? blendRgb(parsedFg.rgb, nextState.hl, parsedFg.alpha) : parsedFg.rgb;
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

    if (savedStyles.size > 0) this.savedLightInlineStyles.set(document, savedStyles);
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

  private shouldSkipUnownedAbortedDisplay(rendition: Rendition, target: unknown): boolean {
    if (this.abortedDisplayGuards.size === 0) return false;
    if (
      this.pendingLinkOperation !== null &&
      this.pendingLinkOperation.generation === this.locationGeneration
    ) {
      return false;
    }
    const normalizedTarget = typeof target === 'string' ? target : undefined;
    const currentStartCfi = this.current?.start.cfi ?? rendition.location?.start?.cfi ?? null;
    if (normalizedTarget !== undefined && normalizedTarget === currentStartCfi) {
      return false;
    }
    if (
      this.activeDisplayGeneration === this.locationGeneration &&
      this.activeDisplayTarget !== null &&
      this.activeDisplayTarget === (normalizedTarget ?? '')
    ) {
      return false;
    }
    for (const guard of this.abortedDisplayGuards) {
      if (!guard.settled && guard.target === normalizedTarget) {
        return true;
      }
    }
    return false;
  }

  private instrumentRenditionQueue(rendition: Rendition): void {
    const expandableRendition = rendition as unknown as ExpandableRendition;
    if (!this.patchedQueueRenditions.has(rendition)) {
      this.patchedQueueRenditions.add(rendition);
      if (typeof expandableRendition._display === 'function') {
        const internalDisplay = expandableRendition._display.bind(rendition);
        expandableRendition._display = (target?: unknown, ...rest: unknown[]) => {
          const activeOp = this.executingRenditionDisplay;
          if (activeOp?.isAborted()) {
            return Promise.resolve();
          }
          if (
            !activeOp &&
            this.internalDisplayDepth === 0 &&
            this.shouldSkipUnownedAbortedDisplay(rendition, target)
          ) {
            return Promise.resolve();
          }
          return internalDisplay(target, ...rest);
        };
      }
    }
    const renditionQueue = expandableRendition.q;
    if (
      !renditionQueue ||
      typeof renditionQueue.enqueue !== 'function' ||
      this.patchedRenditionQueues.has(renditionQueue)
    ) {
      return;
    }
    this.patchedRenditionQueues.add(renditionQueue);
    const originalEnqueue = renditionQueue.enqueue.bind(renditionQueue);
    renditionQueue.enqueue = (...enqueueArgs: unknown[]) => {
      const task = enqueueArgs[0];
      const isDisplayTask = typeof task === 'function' && task === expandableRendition._display;
      const ownedBySession = this.enqueuingAwaitedDisplay;
      const queueList = this.getRenditionQueueList(rendition);
      if (isDisplayTask && !queueList) {
        const wrappedDisplayTask = (...taskArgs: unknown[]) => {
          const prevOwned = this.currentDisplayOwnedBySession;
          this.currentDisplayOwnedBySession = ownedBySession;
          try {
            return (task as (...inner: unknown[]) => unknown).apply(rendition, taskArgs);
          } finally {
            this.currentDisplayOwnedBySession = prevOwned;
          }
        };
        const queuedPromise = originalEnqueue(wrappedDisplayTask, ...enqueueArgs.slice(1));
        if (!ownedBySession) {
          queuedPromise?.catch?.(() => {});
        }
        return queuedPromise;
      }
      const lengthBefore = queueList ? queueList.length : 0;
      const promise = originalEnqueue(...enqueueArgs);
      if (isDisplayTask && !ownedBySession) {
        promise?.catch?.(() => {});
      }
      if (isDisplayTask && queueList && queueList.length > lengthBefore) {
        const queuedEntry = queueList[queueList.length - 1] ?? null;
        const originalTask = queuedEntry?.task;
        if (queuedEntry && typeof originalTask === 'function') {
          if (this.executingRenditionDisplay === null && !ownedBySession) {
            const isLinkedNavigation =
              this.pendingLinkOperation !== null &&
              this.pendingLinkOperation.generation === this.locationGeneration;
            const generation = this.locationGeneration;
            const pendingAtEnqueue = this.hasPendingTurnSequence();
            const target = typeof enqueueArgs[1] === 'string' ? enqueueArgs[1] : undefined;
            const cancelSet = this.pendingInternalDisplayCancels;
            let cancelled = false;
            let taskStarted = false;
            const isStale = () =>
              cancelled ||
              this.destroying ||
              this.destroyed ||
              this.rendition !== rendition ||
              !this.isCurrentLocationOperation(generation) ||
              (!isLinkedNavigation && !pendingAtEnqueue && this.hasPendingTurnSequence()) ||
              (!isLinkedNavigation && this.shouldSkipUnownedAbortedDisplay(rendition, target));
            const opState: ActiveRenditionDisplay = {
              target,
              generation,
              isAborted: isStale,
              shouldSuppressReportLocation: () => taskStarted && isStale(),
              managerPromises: [],
              pendingViews: new Set(),
            };
            const cancel = () => {
              if (cancelled) return;
              cancelled = true;
              cancelSet.delete(cancel);
              if (!taskStarted) {
                const index = queueList.indexOf(queuedEntry);
                if (index >= 0) {
                  queueList.splice(index, 1);
                  queuedEntry.deferred?.resolve?.(undefined);
                }
              } else {
                for (let i = queueList.length - 1; i >= 0; i -= 1) {
                  const item = queueList[i];
                  if (
                    item?.task?.name === 'reportedLocation' ||
                    item?.task?.name === 'bound reportedLocation'
                  ) {
                    queueList.splice(i, 1);
                    item.dropPendingReport?.();
                    item.deferred?.resolve?.(undefined);
                  }
                }
              }
              if (this.rendition === rendition) {
                if (opState.pendingViews.size > 0) {
                  (rendition as unknown as ExpandableRendition).manager?.clear?.();
                  if (isLinkedNavigation && this.current?.start.cfi) {
                    this.pendingAbortRestoreCfi = this.current.start.cfi;
                  }
                }
                for (const abortView of [...opState.pendingViews]) {
                  abortView();
                }
              }
            };
            cancelSet.add(cancel);
            queuedEntry.task = (...taskArgs: unknown[]) => {
              if (opState.isAborted()) {
                cancelSet.delete(cancel);
                return undefined;
              }
              taskStarted = true;
              if (!isLinkedNavigation) {
                const activeManager = this.getManager();
                if (!activeManager || !this.isLayoutUpToDate(activeManager)) {
                  this.expandActiveViews(rendition);
                }
                this.internalDisplayDepth += 1;
              }
              const priorExecuting = this.executingRenditionDisplay;
              const prevOwned = this.currentDisplayOwnedBySession;
              this.executingRenditionDisplay = opState;
              this.currentDisplayOwnedBySession = false;
              try {
                return originalTask.apply(rendition, taskArgs);
              } finally {
                if (!isLinkedNavigation) {
                  this.internalDisplayDepth = Math.max(0, this.internalDisplayDepth - 1);
                }
                this.currentDisplayOwnedBySession = prevOwned;
                this.executingRenditionDisplay = priorExecuting;
              }
            };
            void Promise.resolve(promise).finally(() => {
              cancelSet.delete(cancel);
            });
            if (!isLinkedNavigation && opState.isAborted()) {
              cancel();
            }
          } else if (this.executingRenditionDisplay === null) {
            queuedEntry.task = (...taskArgs: unknown[]) => {
              const prevOwned = this.currentDisplayOwnedBySession;
              this.currentDisplayOwnedBySession = ownedBySession;
              try {
                return originalTask.apply(rendition, taskArgs);
              } finally {
                this.currentDisplayOwnedBySession = prevOwned;
              }
            };
          }
        }
      }
      return promise;
    };
  }

  private installViewExpansion(rendition: Rendition): void {
    this.instrumentRenditionQueue(rendition);
    const manager = (rendition as unknown as ExpandableRendition).manager;
    if (!manager || this.expandedManagers.has(manager)) return;
    this.expandedManagers.add(manager);
    if (typeof manager.display === 'function') {
      const managerDisplay = manager.display.bind(manager);
      manager.display = (...args: unknown[]) => {
        const activeOp = this.executingRenditionDisplay;
        if (activeOp?.isAborted()) {
          return Promise.reject(createAbortedViewDisplayError());
        }
        const rawResult = managerDisplay(...args);
        if (
          activeOp &&
          rawResult &&
          typeof (rawResult as PromiseLike<unknown>).then === 'function'
        ) {
          const tracked = rawResult as Promise<unknown>;
          activeOp.managerPromises.push(tracked);
          tracked.then(
            () => {
              if (activeOp.shouldSuppressReportLocation()) {
                this.suppressAbortedReportLocation = true;
                queueMicrotask(() => {
                  this.suppressAbortedReportLocation = false;
                });
                return;
              }
              this.reportingLocationOwner = activeOp;
              queueMicrotask(() => {
                if (this.reportingLocationOwner === activeOp) {
                  this.reportingLocationOwner = null;
                }
              });
            },
            () => {},
          );
          return tracked;
        }
        return rawResult;
      };
    }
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
    if (typeof manager.createView !== 'function') return;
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
    const ownerOp = this.executingRenditionDisplay;
    const createdDisplayOwned = this.currentDisplayOwnedBySession;
    let destroyed = false;
    let displayInFlight = false;
    let callerAwaitsDisplay = false;
    let owningTurn: ReaderSession['activeTurn'] = null;
    let activeDisplaying: ExpandableRendition['displaying'] = undefined;
    let rejectDestroyed: (reason?: unknown) => void = () => {};
    const destroyedPromise = new Promise<never>((_resolve, reject) => {
      rejectDestroyed = reject;
    });
    destroyedPromise.catch(() => {});

    const isViewAborted = () => destroyed || Boolean(ownerOp?.isAborted()) || !this.rendition;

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
      if (this.inResizeExecution || this.handlingResizedEvent) {
        this.viewAbortedDuringStageResize = true;
      }
      recordTurnAbort();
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

    if (typeof view.hide === 'function') {
      const hide = view.hide.bind(view);
      view.hide = (...args: unknown[]) => {
        if (!view.iframe) {
          if (view.element?.style) {
            view.element.style.visibility = 'hidden';
          }
          view.stopExpanding = true;
          return undefined;
        }
        return hide(...args);
      };
    }

    if (typeof view.destroy === 'function') {
      const destroy = view.destroy.bind(view);
      view.destroy = (...args: unknown[]) => {
        abortPendingDisplay();
        if (view.contents) this.cleanupContents(view.contents);
        return destroy(...args);
      };
    }

    if (typeof view.load === 'function') {
      const load = view.load.bind(view);
      view.load = (...args: unknown[]) => {
        if (isViewAborted()) {
          return Promise.reject(createAbortedViewDisplayError());
        }
        return load(...args);
      };
    }

    if (typeof view.render === 'function') {
      const render = view.render.bind(view);
      view.render = async (...args: unknown[]) => {
        if (isViewAborted()) {
          throw createAbortedViewDisplayError();
        }
        const rendered = await render(...args);
        if (isViewAborted()) {
          throw createAbortedViewDisplayError();
        }
        return rendered;
      };
    }

    if (typeof view.display === 'function') {
      const display = view.display.bind(view);
      view.display = async (...args: unknown[]) => {
        if (isViewAborted()) {
          throw createAbortedViewDisplayError();
        }
        owningTurn = this.activeTurn;
        callerAwaitsDisplay =
          this.currentDisplayOwnedBySession ??
          createdDisplayOwned ??
          this.displayOperationCount > 0;
        activeDisplaying = (this.rendition as unknown as ExpandableRendition | null)?.displaying;
        let awaitedReadiness: ContentReadiness | undefined;
        displayInFlight = true;
        this.pendingViewWaits.add(abortPendingDisplay);
        ownerOp?.pendingViews.add(abortPendingDisplay);
        try {
          const rawDisplayed = display(...args);
          rawDisplayed?.catch?.(() => {});
          const displayed = await Promise.race([rawDisplayed, destroyedPromise]);
          if (isViewAborted() || !view.contents) {
            recordTurnAbort();
            throw createAbortedViewDisplayError();
          }
          awaitedReadiness = this.getContentReadiness(view.contents);
          awaitedReadiness.awaitingExpansion = true;
          await Promise.race([awaitedReadiness.promise, destroyedPromise]);
          awaitedReadiness.awaitingExpansion = false;
          if (isViewAborted() || !view.contents) {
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
          ownerOp?.pendingViews.delete(abortPendingDisplay);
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
      try {
        (view.contents as unknown as ExpandableContents).resizeCheck?.();
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
      }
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
        ) as HTMLElement | null) ?? (rawTarget as HTMLElement);
      if (focusTarget === doc.documentElement || focusTarget === doc.body) return;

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
    const clearKeyboardActivation = () => {
      if (keyboardActivationTimer !== null) {
        clearTimeout(keyboardActivationTimer);
        keyboardActivationTimer = null;
      }
      lastKeyboardActivation = null;
    };

    const handleLinkClick = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      if (typeof event.button === 'number' && event.button !== 0) return;
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const rawTarget = event.target as Element | null;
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

    const handleLinkKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || event.defaultPrevented || event.repeat) return;
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const rawTarget = event.target as Element | null;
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

    doc.addEventListener('click', handleCaptureClick, true);
    doc.addEventListener('click', handleLinkClick, true);
    doc.addEventListener('dragstart', handleDragStart);
    doc.addEventListener('dragend', handleDragEnd);
    doc.addEventListener('keydown', handleActivationKeyDown, true);
    doc.addEventListener('keydown', handleLinkKeydown, true);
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
      doc.removeEventListener('click', handleCaptureClick, true);
      doc.removeEventListener('click', handleLinkClick, true);
      doc.removeEventListener('dragstart', handleDragStart);
      doc.removeEventListener('dragend', handleDragEnd);
      doc.removeEventListener('keydown', handleActivationKeyDown, true);
      doc.removeEventListener('keydown', handleLinkKeydown, true);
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
    opener: HTMLElement | null,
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

    if (element.localName === 'img') {
      const img = element as HTMLImageElement;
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
      const { alt, caption } = extractIllustrationText(img);
      return {
        src: resolvedSrc,
        alt,
        caption,
        naturalWidth,
        naturalHeight,
        revokeOnClose: false,
      };
    }

    if (element.localName === 'svg') {
      let rootSvg = element;
      while (rootSvg.parentElement?.closest?.('svg')) {
        rootSvg = rootSvg.parentElement.closest('svg')!;
      }
      const { naturalWidth, naturalHeight } = measureSvgDimensions(rootSvg);
      const { alt, caption } = extractIllustrationText(rootSvg);

      const scratchDoc = new DOMParser().parseFromString(
        '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body></body></html>',
        'application/xhtml+xml',
      );
      const clonedSvg = scratchDoc.importNode(rootSvg, true) as Element;
      clonedSvg.querySelectorAll('foreignObject').forEach((node) => node.remove());
      scratchDoc.body.appendChild(clonedSvg);
      await sanitizeEpubDocument(scratchDoc, this.stylesheetCache);
      await inlineLocalSvgImages(clonedSvg, doc, win);

      clonedSvg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      const hasXlinkHref =
        clonedSvg.hasAttribute('xlink:href') ||
        [...clonedSvg.querySelectorAll('*')].some((node) => node.hasAttribute('xlink:href'));
      if (!clonedSvg.hasAttribute('xmlns:xlink') && hasXlinkHref) {
        clonedSvg.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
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
        alt,
        caption,
        naturalWidth,
        naturalHeight,
        revokeOnClose: true,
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

  private disableOffscreenLink(element: HTMLElement): void {
    if (!element.hasAttribute(SAVED_TABINDEX_ATTR)) {
      element.setAttribute(SAVED_TABINDEX_ATTR, element.getAttribute('tabindex') ?? '');
    }
    if (element.getAttribute('tabindex') !== '-1') {
      element.setAttribute('tabindex', '-1');
    }
  }

  private restoreSavedTabIndex(element: HTMLElement): void {
    if (!element.hasAttribute(SAVED_TABINDEX_ATTR)) return;
    const saved = element.getAttribute(SAVED_TABINDEX_ATTR) ?? '';
    element.removeAttribute(SAVED_TABINDEX_ATTR);
    if (saved === '') element.removeAttribute('tabindex');
    else element.setAttribute('tabindex', saved);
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
      const queried = doc.querySelectorAll<HTMLElement>(FOCUSABLE_LINK_SELECTOR);
      const links: HTMLElement[] = [];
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

    let state = this.contentLinkStates.get(contents);
    if (
      state?.hasSynced &&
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

    const needsReindex =
      !state.indexed ||
      state.indexedLayoutGeneration !== this.layoutGeneration ||
      state.indexedLayoutRevision !== state.layoutRevision ||
      state.indexedFrameWidth !== metrics.frameWidth ||
      state.indexedFrameHeight !== metrics.frameHeight ||
      state.indexedViewportWidth !== metrics.viewportWidth ||
      state.indexedViewportHeight !== metrics.viewportHeight;

    this.syncingColumnLinksDepth += 1;
    try {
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
    const bucketWidth = metrics.viewportWidth;
    state.buckets.clear();
    state.wideLinks.length = 0;
    state.bucketWidth = bucketWidth;
    if (initialMeasurement) state.visibleLinks.clear();

    for (let i = 0; i < state.links.length; i += 1) {
      const link = state.links[i]!;
      const rects = this.getElementRects(link);
      if (rects.length > 0) {
        const entry: IndexedLink = { link, rects };
        let placedWide = false;
        for (let r = 0; r < rects.length; r += 1) {
          const rect = rects[r]!;
          if (!Number.isFinite(rect.left) || !Number.isFinite(rect.right)) continue;
          const startBucket = Math.floor(rect.left / bucketWidth);
          const endBucket =
            rect.right > rect.left ? Math.ceil(rect.right / bucketWidth) - 1 : startBucket;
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
  ): Set<HTMLElement> {
    const nextVisible = new Set<HTMLElement>();
    const edgeA = -metrics.frameOffsetLeft + VIEWPORT_RECT_EPSILON;
    const edgeB = -metrics.frameOffsetLeft + metrics.viewportWidth - VIEWPORT_RECT_EPSILON;
    const minX = Math.min(edgeA, edgeB);
    const maxX = Math.max(edgeA, edgeB);
    const startBucket = Math.floor(minX / state.bucketWidth);
    const endBucket = maxX > minX ? Math.ceil(maxX / state.bucketWidth) - 1 : startBucket;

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
      range.selectNodeContents(element);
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
    element: HTMLElement,
    contents: Contents,
  ): Promise<void> {
    if (!this.rendition) return;
    try {
      const pending = this.navigateToTarget(cfi, false);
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
    return this.epubContainer;
  }

  private hasPendingNavigation(): boolean {
    return (
      this.hasPendingTurnSequence() ||
      this.pendingLinkOperation !== null ||
      this.activeJump !== null ||
      this.pendingJumpOperation !== null
    );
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
    return this.displayOperationCount > 0 || this.hasPendingNavigation() || Boolean(displaying);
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
    const currentIndex = this.current?.start?.index;
    if (typeof currentIndex === 'number') {
      const matching = combined.filter(
        (item) => item.sectionIndex === undefined || item.sectionIndex === currentIndex,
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
    if (!rendition || this.destroyed || this.destroying || !this.renditionStarted) return false;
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
    if (this.destroyed || this.destroying || !this.isCurrentLocationOperation(generation)) return;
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
        throw new Error('EPUB startup display did not surface a visible page.');
      }
    }
    this.syncImmediateRestoreLocation(generation);
  }

  private shouldDeferViewportResize(): boolean {
    return (
      !this.isRenditionManagerReady() ||
      (this.activeTargetOperations === 0 && this.hasPendingPageTurn())
    );
  }

  private flushPendingViewportResize(): boolean {
    if (this.shouldDeferViewportResize()) return false;
    const revisionBefore = this.resizeRevision;
    if (this.pendingLayoutSync && this.rendition) {
      this.pendingManagerResize = null;
      this.flushPendingLayoutSync();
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
        this.syncPaginationLayout(this.appearance ?? defaultAppearance);
        return this.resizeRevision !== revisionBefore;
      }
      this.getManager()?.resize?.();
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
        return;
      }
      this.pendingLayoutSync = false;
      this.syncPaginationLayout(this.appearance ?? defaultAppearance);
    });
    this.resizeObserver.observe(target);
  }

  private applyPreDisplayStageSettings(appearance: Appearance): void {
    if (!this.pendingLayoutSync || !this.rendition) return;
    const viewportWidth = this.viewportSize?.width ?? 0;
    const viewportHeight = this.viewportSize?.height ?? 0;
    const nextLayout = resolveReaderPaginationLayout(viewportWidth, viewportHeight, appearance);
    if (this.renditionStarted) {
      this.applyRenditionGapAndSpread(nextLayout.gap, nextLayout.minSpreadWidth);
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

  private syncPaginationLayout(appearance: Appearance): void {
    const viewportWidth = this.viewportSize?.width ?? 0;
    const viewportHeight = this.viewportSize?.height ?? 0;
    const nextLayout = resolveReaderPaginationLayout(viewportWidth, viewportHeight, appearance);
    if (this.renditionStarted) {
      this.applyRenditionGapAndSpread(nextLayout.gap, nextLayout.minSpreadWidth);
    }
    if (nextLayout.stageWidth <= 0 || nextLayout.stageHeight <= 0) return;
    if (
      this.appliedStageSize?.width === nextLayout.stageWidth &&
      this.appliedStageSize.height === nextLayout.stageHeight
    ) {
      this.pendingLayoutSync = false;
      return;
    }
    if (!this.isRenditionManagerReady()) {
      this.pendingLayoutSync = true;
      this.applyPreDisplayStageSettings(appearance);
      return;
    }
    if (this.shouldDeferViewportResize()) {
      this.pendingLayoutSync = true;
      return;
    }
    this.pendingLayoutSync = false;
    this.resizeStage(nextLayout.stageWidth, nextLayout.stageHeight);
  }

  private flushPendingLayoutSync(): void {
    if (!this.pendingLayoutSync || !this.rendition) return;
    this.syncPaginationLayout(this.appearance ?? defaultAppearance);
  }

  private applyRenditionGapAndSpread(gap: number, minSpreadWidth: number): void {
    const rendition = this.rendition as InternalRendition | null;
    if (!rendition) return;
    if (rendition.settings) {
      rendition.settings.gap = gap;
      rendition.settings.minSpreadWidth = minSpreadWidth;
      rendition.settings.spread = 'auto';
    }
    if (rendition.manager?.settings) {
      rendition.manager.settings.gap = gap;
      rendition.manager.settings.minSpreadWidth = minSpreadWidth;
      rendition.manager.settings.spread = 'auto';
    }
    if (typeof rendition.spread === 'function') {
      rendition.spread('auto', minSpreadWidth);
    }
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
    const managerWithStageSize = (
      rendition as { manager?: { _stageSize?: { width?: number; height?: number } } }
    ).manager;
    const previousStageSize = managerWithStageSize?._stageSize
      ? { ...managerWithStageSize._stageSize }
      : undefined;
    const abortableInFlight = this.inFlightDisplayCount > 0 && this.inFlightDisplayAbortOnResize;
    const priorLocationForAbort = abortableInFlight
      ? (this.current ?? this.readCurrentRenditionLocation() ?? rendition.location ?? null)
      : null;
    if (abortableInFlight) {
      this.abortInFlightDisplay();
      if (
        priorLocationForAbort &&
        (rendition.location?.start?.cfi ?? null) !== priorLocationForAbort.start.cfi
      ) {
        setWritableRenditionLocation(rendition, priorLocationForAbort);
      }
      if (
        managerWithStageSize &&
        previousStageSize &&
        (previousStageSize.width !== stageWidth || previousStageSize.height !== stageHeight) &&
        managerWithStageSize._stageSize?.width === stageWidth &&
        managerWithStageSize._stageSize?.height === stageHeight
      ) {
        managerWithStageSize._stageSize = previousStageSize;
      }
    } else if (
      this.activeTargetOperations === 0 &&
      !this.activeInitialDisplay &&
      'manager' in rendition &&
      !rendition.location?.start?.cfi
    ) {
      const fallbackLocation = this.current ?? this.readCurrentRenditionLocation();
      if (fallbackLocation) {
        setWritableRenditionLocation(rendition, fallbackLocation);
      }
    }
    const hadDisplayedLocation = Boolean(
      rendition.location?.start?.cfi || priorLocationForAbort?.start?.cfi,
    );
    const queueListBeforeResize = this.getRenditionQueueList(rendition);
    const queueLenBeforeResize = queueListBeforeResize ? queueListBeforeResize.length : 0;
    this.appliedStageSize = { width: stageWidth, height: stageHeight };
    this.layoutGeneration += 1;
    this.handlingResizedEvent = false;
    this.viewAbortedDuringStageResize = false;
    this.initialRestoreReportedCfi = null;
    this.resizeRevision += 1;
    this.appliedLayoutState = null;
    this.invalidateTextNodeCache();
    this.displayOperationCount += 1;
    this.inResizeExecution = true;
    try {
      if (
        this.reflowAnchorCfi &&
        this.activeTargetOperations === 0 &&
        !this.hasPendingNavigation()
      ) {
        // epub.js forwards the optional anchor to the manager, but its type declaration omits it.
        const anchoredRendition = rendition as Rendition & {
          resize(width: number, height: number, epubcfi: string): void;
        };
        anchoredRendition.resize(stageWidth, stageHeight, this.reflowAnchorCfi);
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
    if (
      !abortableInFlight &&
      this.inFlightDisplayCount > 0 &&
      this.synchronousNavigationDepth === 0 &&
      !this.handlingResizedEvent &&
      !this.viewAbortedDuringStageResize &&
      typeof (rendition as InternalRendition).manager?.isRendered !== 'function'
    ) {
      this.abortInFlightDisplay();
      if (this.current) {
        setWritableRenditionLocation(rendition, this.current);
      }
    }
    if (abortableInFlight && priorLocationForAbort?.start?.cfi && this.rendition === rendition) {
      const queueListAfterResize = this.getRenditionQueueList(rendition);
      const resizeQueuedDisplay =
        queueListAfterResize !== null && queueListAfterResize.length > queueLenBeforeResize;
      if (!resizeQueuedDisplay) {
        const hasViewsFn =
          typeof (rendition as unknown as ExpandableRendition).views === 'function';
        const viewsEmpty = hasViewsFn && this.getRenderedViews().length === 0;
        const managerCfi = viewsEmpty ? null : this.getManagerStartCfi();
        if (viewsEmpty || (managerCfi !== null && managerCfi !== priorLocationForAbort.start.cfi)) {
          this.preserveCfi(priorLocationForAbort.start.cfi, this.locationGeneration, true);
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
    if (this.getAxis() === 'vertical') return 1;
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

  private async restoreInitialLocation(
    cfi: string | null,
    serverXPath: string | null,
    serverPercentage: number | null,
    restoreGeneration: number,
  ): Promise<boolean> {
    if (cfi) {
      try {
        const resolvedOrPromise = this.resolveValidCfi(
          cfi,
          undefined,
          () =>
            this.destroyed ||
            this.destroying ||
            !this.isCurrentLocationOperation(restoreGeneration),
        );
        const resolvedCfi =
          typeof resolvedOrPromise === 'string' || resolvedOrPromise === null
            ? resolvedOrPromise
            : await resolvedOrPromise;
        if (!this.isCurrentLocationOperation(restoreGeneration)) return false;
        if (resolvedCfi && (await this.displayAtGeneration(resolvedCfi, restoreGeneration))) {
          return true;
        }
      } catch (error) {
        if (this.spineSanitizerError) throw this.spineSanitizerError;
        void error;
        // A saved CFI can name a section removed in a newer copy of the EPUB.
      }
    }
    if (serverXPath && (await this.displayXPath(serverXPath, restoreGeneration))) return true;
    if (
      serverPercentage &&
      serverPercentage > 0 &&
      (await this.displayPercentage(serverPercentage, restoreGeneration))
    ) {
      return true;
    }
    return this.displayAtGeneration(undefined, restoreGeneration);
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

  private clearUserNavigationState(): void {
    this.dispatchedTurnSequence = this.turnSequence;
    this.resolvedTurnSequence = this.turnSequence;
    this.queuedReportTurnSequence = this.turnSequence;
    this.pageTurnTargetSequence = this.turnSequence;
    this.inFlightTurnSequences.length = 0;
    this.pendingReports.length = 0;
    this.resetUserNavigationMetadata();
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
    this.clearUserNavigationState();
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
      const isInitialRestore =
        !this.current?.start?.cfi &&
        !rendition.location?.start?.cfi &&
        !this.hasPendingTurnSequence();
      if (isInitialRestore) {
        this.initialDisplayTarget = target ?? '';
      }
      const resizeRevisionBefore = this.resizeRevision;
      const attemptController = new AbortController();
      const previousAbort = this.activeDisplayAbort;
      this.activeDisplayAbort = attemptController;
      previousAbort?.abort();
      this.activeInitialDisplay = isInitialRestore;
      this.activeTargetOperations += 1;
      this.inFlightDisplayCount += 1;
      try {
        const isSyncNav = this.activeNavigationGeneration === generation;
        if (isSyncNav) this.synchronousNavigationDepth += 1;
        let displayPromise: Promise<void>;
        try {
          displayPromise = this.awaitRenditionDisplay(target, attemptController.signal, generation);
        } finally {
          if (isSyncNav) {
            this.synchronousNavigationDepth = Math.max(0, this.synchronousNavigationDepth - 1);
          }
        }
        await displayPromise;
        if (!this.isCurrentLocationOperation(generation) || attemptController.signal.aborted) {
          return false;
        }
        if (this.resizeRevision !== resizeRevisionBefore) {
          continue;
        }
        if (!this.hasDisplayedManagerView(rendition)) {
          return false;
        }
        return true;
      } catch (error) {
        if (this.spineSanitizerError) throw this.spineSanitizerError;
        if (!this.isCurrentLocationOperation(generation) || attemptController.signal.aborted) {
          return false;
        }
        if (isAbortedViewDisplayError(error)) {
          if (this.resizeRevision !== resizeRevisionBefore) {
            continue;
          }
          return false;
        }
        if (isInitialRestore && this.initialDisplayTarget === (target ?? '') && !this.current) {
          this.initialDisplayTarget = null;
        }
        throw error;
      } finally {
        if (isInitialRestore) {
          this.activeInitialDisplay = false;
        }
        if (this.activeDisplayAbort === attemptController) {
          this.activeDisplayAbort = null;
        }
        this.inFlightDisplayCount = Math.max(0, this.inFlightDisplayCount - 1);
        this.activeTargetOperations = Math.max(0, this.activeTargetOperations - 1);
        if (this.activeTargetOperations === 0) this.flushPreReflowCaptures();
      }
    }
    return false;
  }

  private async displayXPathStatus(
    xpath: string,
    generation: number,
    signal?: AbortSignal,
  ): Promise<ReaderCfiDisplayStatus> {
    const rendition = this.rendition;
    if (!rendition || !this.isCurrentLocationOperation(generation) || signal?.aborted) {
      return 'aborted';
    }
    const target = parseKavitaXPath(xpath);
    if (!target) return 'missing';
    const section = this.getSpine().sections[target.spineIndex];
    if (!section) return 'missing';
    try {
      if (target.contentXPath !== '/html/body') {
        const loaded = await this.loadSectionDocument(section);
        if (!this.isCurrentLocationOperation(generation) || signal?.aborted) {
          loaded?.unloadAfterFailure();
          return 'aborted';
        }
        if (!loaded || !resolveContentXPath(loaded.document, target.contentXPath)) {
          loaded?.unloadAfterFailure();
          return 'missing';
        }
      }
      await this.awaitRenditionDisplay(section.href, signal, generation);
      if (!this.isCurrentLocationOperation(generation) || signal?.aborted) return 'aborted';
      if (target.contentXPath === '/html/body') return 'displayed';
      const contents = this.getLoadedContents().find(
        (item) => item.sectionIndex === target.spineIndex,
      );
      if (!contents) return 'missing';
      const node = resolveContentXPath(contents.document, target.contentXPath);
      if (!node) return 'missing';
      const cfi = this.cfiFromXPathNode(contents, node);
      if (!(contents.range(cfi) as Range | null)) return 'missing';
      await this.awaitRenditionDisplay(cfi, signal, generation);
      return !this.isCurrentLocationOperation(generation) || signal?.aborted
        ? 'aborted'
        : 'displayed';
    } catch (error) {
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      return !this.isCurrentLocationOperation(generation) ||
        Boolean(signal?.aborted) ||
        isAbortedViewDisplayError(error)
        ? 'aborted'
        : 'missing';
    }
  }

  private async displayPercentageStatus(
    percentage: number,
    generation: number,
    signal?: AbortSignal,
  ): Promise<ReaderCfiDisplayStatus> {
    if (!this.isCurrentLocationOperation(generation) || signal?.aborted) return 'aborted';
    if (!Number.isFinite(percentage)) return 'missing';
    const { sections } = this.getSpine();
    const target = resolveSpinePercentageTarget(percentage, sections.length);
    if (!target) return 'missing';
    const section = sections[target.sectionIndex];
    if (!section) return 'missing';
    try {
      let rendered = await this.readRenderedLocation();
      if (!this.isCurrentLocationOperation(generation) || signal?.aborted) return 'aborted';
      if (!rendered || !this.matchesSpineHref(rendered.start.href, section.href)) {
        await this.awaitRenditionDisplay(section.href, signal, generation);
        if (!this.isCurrentLocationOperation(generation) || signal?.aborted) return 'aborted';
        rendered = await this.readRenderedLocation();
        if (!this.isCurrentLocationOperation(generation) || signal?.aborted) return 'aborted';
      }
      const renderedPosition = rendered?.start
        ? this.locationPagePosition(rendered)
        : { pageIndex: 0, pageCount: 1 };
      const totalPages = renderedPosition.pageCount;
      const currentPageIndex = renderedPosition.pageIndex;
      const targetPageIndex = resolveSectionPageIndex(target.sectionProgress, totalPages);
      if (targetPageIndex !== currentPageIndex) {
        const moved = await this.moveToSectionPage(
          targetPageIndex,
          totalPages,
          generation,
          section.href,
        );
        if (!moved) {
          return !this.isCurrentLocationOperation(generation) || signal?.aborted
            ? 'aborted'
            : 'missing';
        }
      }
      return !this.isCurrentLocationOperation(generation) || signal?.aborted
        ? 'aborted'
        : 'displayed';
    } catch (error) {
      this.clearPendingJump(generation);
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      return !this.isCurrentLocationOperation(generation) ||
        Boolean(signal?.aborted) ||
        isAbortedViewDisplayError(error)
        ? 'aborted'
        : 'missing';
    }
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
    const { sections } = this.getSpine();
    const target = resolveSpinePercentageTarget(percentage, sections.length);
    if (!target) return false;
    const section = sections[target.sectionIndex];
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
            if (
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
          settings?: { axis?: string; direction?: string };
          layout?: { delta?: number; height?: number };
          views?: {
            first?: () => { width?: () => number; height?: () => number } | undefined;
          };
          moveTo?: (offset: { left: number; top: number }, width?: number) => void;
        };
      }
    ).manager;
    const isVertical =
      Boolean(manager?.isPaginated && manager.settings?.axis === 'vertical') ||
      this.getAxis() === 'vertical';
    const delta =
      (isVertical ? manager?.layout?.delta || manager?.layout?.height : manager?.layout?.delta) ??
      0;
    const moveTo = manager?.moveTo;
    if (delta <= 0 || typeof moveTo !== 'function') return false;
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
        const firstView = manager?.views?.first?.();
        if (isVertical) {
          const viewHeight = firstView?.height?.() ?? totalPages * delta;
          moveTo.call(manager, { left: 0, top: targetPageIndex * delta }, viewHeight);
        } else {
          const viewWidth = firstView?.width?.() ?? totalPages * delta;
          const isHorizontalRtl = manager?.settings?.direction === 'rtl';
          const left = isHorizontalRtl
            ? Math.max(0, viewWidth - (targetPageIndex + 1) * delta)
            : targetPageIndex * delta;
          moveTo.call(manager, { left, top: 0 }, viewWidth);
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

  private enqueueNavigationDispatchMarker(generation: number, sequence: number): void {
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
          if (!this.isCurrentLocationOperation(generation) || !this.hasPendingTurnSequence()) {
            return;
          }
          if (!this.lastReportedUserCfi) {
            this.userNavigationStartCfi =
              this.readCurrentRenditionLocation()?.start.cfi ??
              this.current?.start.cfi ??
              this.rendition?.location?.start.cfi ??
              this.userNavigationStartCfi;
          }
          if (sequence > this.dispatchedTurnSequence) {
            this.dispatchedTurnSequence = sequence;
          }
        })
        .catch(() => {});
      return;
    }
    if (sequence > this.dispatchedTurnSequence) {
      this.dispatchedTurnSequence = sequence;
    }
  }

  private finishImmediateUserNavigation(generation: number, sequence: number): void {
    if (this.isCurrentLocationOperation(generation) && this.resolvedTurnSequence < sequence) {
      if (sequence > this.dispatchedTurnSequence) {
        this.dispatchedTurnSequence = sequence;
      }
      if (!this.rendition || !this.patchedRenditions.has(this.rendition)) {
        const immediateLocation = this.readCurrentRenditionLocation();
        const compareCfi =
          this.lastReportedUserCfi ??
          this.userNavigationStartCfi ??
          this.current?.start.cfi ??
          null;
        const moved = compareCfi
          ? immediateLocation?.start.cfi !== compareCfi
          : !this.reflowPending;
        if (immediateLocation && moved) {
          this.applyRelocation?.(immediateLocation, true);
        }
      }
    }
  }

  private async navigateToValidatedCfi(
    cfi: string,
    origin: 'navigation' | 'search' = 'navigation',
  ): Promise<boolean> {
    if (this.pendingLayoutSync || this.pendingManagerResize) {
      this.pageTurnTargetSequence = this.resolvedTurnSequence;
      this.flushPendingViewportResize();
    }
    const previousAbort = this.activeDisplayAbort;
    this.activeDisplayAbort = null;
    const priorLocation = this.snapshotTargetLocation();
    const generation = this.beginLocationOperation(true, false);
    this.cancelPendingPageTurns();
    previousAbort?.abort();
    this.activeNavigationGeneration = generation;
    const sequence = this.turnSequence;
    this.inFlightTurnSequences.push(sequence);
    this.userNavigationOrigin = origin;
    try {
      return await this.runTargetOperation(generation, priorLocation, true, async () => {
        const resolvedOrPromise = this.resolveValidCfi(
          cfi,
          undefined,
          () => !this.isCurrentLocationOperation(generation),
        );
        const resolvedCfi =
          typeof resolvedOrPromise === 'string' || resolvedOrPromise === null
            ? resolvedOrPromise
            : await resolvedOrPromise;
        if (!this.isCurrentLocationOperation(generation)) {
          return false;
        }
        if (!resolvedCfi) {
          if (sequence === this.turnSequence) {
            this.clearUserNavigationState();
          }
          const restoreCfi = this.pendingAbortRestoreCfi;
          if (restoreCfi && !this.destroying && !this.destroyed && this.rendition) {
            const hasViewsFn =
              typeof (this.rendition as unknown as ExpandableRendition).views === 'function';
            const viewsEmpty = hasViewsFn && this.getRenderedViews().length === 0;
            const managerCfi = viewsEmpty ? null : this.getManagerStartCfi();
            if (viewsEmpty || (managerCfi !== null && managerCfi !== restoreCfi)) {
              this.preserveCfi(restoreCfi, generation, true);
            }
          }
          return false;
        }
        this.enqueueNavigationDispatchMarker(generation, sequence);
        const completed = await this.displayAtGeneration(resolvedCfi, generation);
        if (completed) {
          this.finishImmediateUserNavigation(generation, sequence);
        } else if (this.isCurrentLocationOperation(generation) && sequence === this.turnSequence) {
          this.clearUserNavigationState();
        }
        return completed;
      });
    } catch {
      this.removeSequence(this.inFlightTurnSequences, sequence);
      if (this.isCurrentLocationOperation(generation) && sequence === this.turnSequence) {
        this.clearUserNavigationState();
      }
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      return false;
    } finally {
      if (this.activeNavigationGeneration === generation) {
        this.activeNavigationGeneration = null;
      }
      this.removeSequence(this.inFlightTurnSequences, sequence);
      if (!this.hasPendingPageTurn()) {
        this.flushPendingViewportResize();
      }
    }
  }

  private async navigateToTarget(
    target: string,
    rethrowErrors: boolean,
    origin: 'navigation' | 'search' = 'navigation',
  ): Promise<boolean> {
    if (this.pendingLayoutSync || this.pendingManagerResize) {
      this.pageTurnTargetSequence = this.resolvedTurnSequence;
      this.flushPendingViewportResize();
    }
    const previousAbort = this.activeDisplayAbort;
    this.activeDisplayAbort = null;
    const priorLocation = this.snapshotTargetLocation();
    const generation = this.beginLocationOperation(true, false);
    this.cancelPendingPageTurns();
    previousAbort?.abort();
    this.activeNavigationGeneration = generation;
    const sequence = this.turnSequence;
    this.inFlightTurnSequences.push(sequence);
    this.userNavigationOrigin = origin;
    this.enqueueNavigationDispatchMarker(generation, sequence);
    try {
      return await this.runTargetOperation(generation, priorLocation, false, async () => {
        const completed = await this.displayAtGeneration(target, generation);
        if (completed) {
          this.finishImmediateUserNavigation(generation, sequence);
        } else if (this.isCurrentLocationOperation(generation) && sequence === this.turnSequence) {
          this.clearUserNavigationState();
        }
        return completed;
      });
    } catch (error) {
      this.removeSequence(this.inFlightTurnSequences, sequence);
      if (this.isCurrentLocationOperation(generation) && sequence === this.turnSequence) {
        this.clearUserNavigationState();
      }
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      if (rethrowErrors) throw error;
      return false;
    } finally {
      if (this.activeNavigationGeneration === generation) {
        this.activeNavigationGeneration = null;
      }
      this.removeSequence(this.inFlightTurnSequences, sequence);
      if (!this.hasPendingPageTurn()) {
        this.flushPendingViewportResize();
      }
    }
  }

  private async turnByDirection(direction: 'next' | 'previous'): Promise<void> {
    const previousAbort = this.activeDisplayAbort;
    this.activeDisplayAbort = null;
    const priorLocation = this.snapshotTargetLocation();
    const hadPendingAbortRestore = this.pendingAbortRestoreCfi !== null;
    const restoreCfiCandidate = this.pendingAbortRestoreCfi ?? priorLocation?.start?.cfi ?? null;
    const generation = this.beginLocationOperation(true, true);
    this.activePageTurnGeneration = generation;
    previousAbort?.abort();
    this.cancelPendingInternalDisplays();
    this.activeNavigationGeneration = generation;
    let sequence = this.turnSequence;
    this.inFlightTurnSequences.push(sequence);
    this.enqueueNavigationDispatchMarker(generation, sequence);
    try {
      await this.runTargetOperation(generation, priorLocation, false, async () => {
        for (
          let attempt = 0;
          attempt < MAX_RESIZE_DISPLAY_ATTEMPTS && this.isCurrentLocationOperation(generation);
          attempt += 1
        ) {
          const rendition = this.rendition;
          if (!rendition) return;

          const needsAbortRestore =
            restoreCfiCandidate !== null &&
            (this.areManagerViewsCleared(rendition) ||
              (() => {
                const managerStart = this.getManagerLocationStart();
                return (
                  (hadPendingAbortRestore &&
                    managerStart !== null &&
                    managerStart.cfi !== restoreCfiCandidate) ||
                  this.isManagerShowingAbortedDisplay(restoreCfiCandidate)
                );
              })());
          if (restoreCfiCandidate && needsAbortRestore) {
            this.removeSequence(this.inFlightTurnSequences, sequence);
            this.clearUserNavigationState();
            if (priorLocation) {
              this.current ??= priorLocation;
              setWritableRenditionLocation(rendition, priorLocation);
            }
            const restored = await this.enqueueGuardedInternalDisplay(
              restoreCfiCandidate,
              generation,
              {
                allowWhileUserNavigationPending: true,
                suppressReportLocation: true,
              },
            );
            if (!restored || !this.isCurrentLocationOperation(generation)) {
              return;
            }
            if (this.pendingAbortRestoreCfi === restoreCfiCandidate) {
              this.pendingAbortRestoreCfi = null;
            }
            this.turnSequence += 1;
            sequence = this.turnSequence;
            this.pageTurnTargetSequence = sequence;
            this.inFlightTurnSequences.push(sequence);
            this.userNavigationOrigin = 'navigation';
            this.pendingLinkOperation = null;
            this.userNavigationStartCfi =
              this.current?.start.cfi ?? this.rendition?.location?.start.cfi ?? restoreCfiCandidate;
            this.lastReportedUserCfi = null;
            this.enqueueNavigationDispatchMarker(generation, sequence);
          }

          const attemptRevision = this.resizeRevision;
          const turn: NonNullable<ReaderSession['activeTurn']> = { abortedSection: null };
          this.activeTurn = turn;
          let turnCancelled = false;
          let turnTaskStarted = false;
          let queuedTurnEntry: QueuedRenditionTask | null = null;
          let turnQueueList: QueuedRenditionTask[] | null = null;
          const turnOpState: ActiveRenditionDisplay = {
            target: undefined,
            generation,
            isAborted: () =>
              turnCancelled || this.destroying || this.destroyed || this.rendition !== rendition,
            shouldSuppressReportLocation: () =>
              turnTaskStarted &&
              (turnCancelled ||
                turn.abortedSection !== null ||
                this.destroying ||
                this.destroyed ||
                this.rendition !== rendition ||
                (!this.isCurrentLocationOperation(generation) && !this.hasPendingPageTurn())),
            managerPromises: [],
            pendingViews: new Set(),
          };
          const cancelTurn = () => {
            if (turnCancelled) return;
            turnCancelled = true;
            this.pendingPageTurnCancels.delete(cancelTurn);
            this.removeSequence(this.inFlightTurnSequences, sequence);
            if (turnQueueList && queuedTurnEntry && !turnTaskStarted) {
              const index = turnQueueList.indexOf(queuedTurnEntry);
              if (index >= 0) {
                turnQueueList.splice(index, 1);
                queuedTurnEntry.deferred?.resolve?.(undefined);
              }
            }
            if (turnQueueList && turnTaskStarted) {
              for (let i = turnQueueList.length - 1; i >= 0; i -= 1) {
                const item = turnQueueList[i];
                if (
                  item?.task?.name === 'reportedLocation' ||
                  item?.task?.name === 'bound reportedLocation'
                ) {
                  turnQueueList.splice(i, 1);
                  item.dropPendingReport?.();
                  item.deferred?.resolve?.(undefined);
                }
              }
            }
            if (this.rendition === rendition) {
              if (turnOpState.pendingViews.size > 0) {
                (rendition as unknown as ExpandableRendition).manager?.clear?.();
              }
              for (const abortView of [...turnOpState.pendingViews]) {
                abortView();
              }
            }
          };
          this.pendingPageTurnCancels.add(cancelTurn);
          try {
            this.synchronousNavigationDepth += 1;
            let turnPromise: Promise<unknown>;
            try {
              turnPromise = this.runDisplayOperation(() => {
                turnQueueList = this.getRenditionQueueList(rendition);
                const lengthBefore = turnQueueList ? turnQueueList.length : 0;
                const priorExecuting = this.executingRenditionDisplay;
                this.executingRenditionDisplay = turnOpState;
                let rawTurn: Promise<unknown>;
                try {
                  rawTurn = direction === 'next' ? rendition.next() : rendition.prev();
                } finally {
                  this.executingRenditionDisplay = priorExecuting;
                }
                if (turnQueueList && turnQueueList.length > lengthBefore) {
                  queuedTurnEntry = turnQueueList[turnQueueList.length - 1] ?? null;
                  const originalTask = queuedTurnEntry?.task;
                  if (queuedTurnEntry && typeof originalTask === 'function') {
                    queuedTurnEntry.task = (...args: unknown[]) => {
                      if (turnOpState.isAborted()) {
                        return undefined;
                      }
                      turnTaskStarted = true;
                      const clearOwner = () => {
                        if (this.reportingLocationOwner === turnOpState) {
                          this.reportingLocationOwner = null;
                        }
                      };
                      const attachOwnerForReport = () => {
                        this.reportingLocationOwner = turnOpState;
                        const entryPromise = queuedTurnEntry?.promise;
                        if (
                          entryPromise &&
                          typeof (entryPromise as PromiseLike<unknown>).then === 'function'
                        ) {
                          void (entryPromise as Promise<unknown>).then(clearOwner, clearOwner);
                        } else {
                          queueMicrotask(clearOwner);
                        }
                      };
                      const prevExec = this.executingRenditionDisplay;
                      this.executingRenditionDisplay = turnOpState;
                      try {
                        const taskResult = originalTask.apply(rendition, args);
                        if (
                          taskResult &&
                          typeof (taskResult as PromiseLike<unknown>).then === 'function'
                        ) {
                          return (taskResult as Promise<unknown>).then(
                            (value) => {
                              attachOwnerForReport();
                              return value;
                            },
                            (err) => {
                              attachOwnerForReport();
                              throw err;
                            },
                          );
                        }
                        attachOwnerForReport();
                        return taskResult;
                      } finally {
                        this.executingRenditionDisplay = prevExec;
                      }
                    };
                  }
                } else {
                  turnTaskStarted = true;
                }
                return rawTurn;
              });
            } finally {
              this.synchronousNavigationDepth = Math.max(0, this.synchronousNavigationDepth - 1);
            }
            await turnPromise;
          } finally {
            this.pendingPageTurnCancels.delete(cancelTurn);
            if (this.activeTurn === turn) this.activeTurn = null;
          }
          if (turnCancelled) return;
          if (!this.isCurrentLocationOperation(generation)) return;

          const abortedSection = turn.abortedSection;
          if (abortedSection) {
            if (this.resizeRevision === attemptRevision) {
              if (sequence === this.turnSequence) {
                this.clearUserNavigationState();
              }
              return;
            }
            if (this.resolvedTurnSequence >= sequence) {
              this.removeSequence(this.inFlightTurnSequences, sequence);
              this.turnSequence += 1;
              sequence = this.turnSequence;
              this.pageTurnTargetSequence = sequence;
              this.inFlightTurnSequences.push(sequence);
            }
            if (sequence > this.dispatchedTurnSequence) {
              this.dispatchedTurnSequence = sequence;
            }
            this.userNavigationOrigin = 'navigation';
            this.userNavigationStartCfi ??= priorLocation?.start?.cfi ?? null;
            if (direction === 'previous') {
              this.pendingPreviousRetry = {
                generation,
                href: abortedSection.href,
                index: abortedSection.index,
              };
            }
            try {
              const completed = await this.displayAtGeneration(abortedSection.href, generation);
              if (completed) {
                this.finishImmediateUserNavigation(generation, sequence);
              } else if (
                this.isCurrentLocationOperation(generation) &&
                sequence === this.turnSequence
              ) {
                this.clearUserNavigationState();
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
            continue;
          }

          this.finishImmediateUserNavigation(generation, sequence);
          return;
        }
        if (this.isCurrentLocationOperation(generation) && sequence === this.turnSequence) {
          this.clearUserNavigationState();
        }
      });
    } catch (error) {
      this.removeSequence(this.inFlightTurnSequences, sequence);
      if (isAbortedViewDisplayError(error) && !this.isCurrentLocationOperation(generation)) {
        return;
      }
      if (this.isCurrentLocationOperation(generation) && sequence === this.turnSequence) {
        this.clearUserNavigationState();
      }
      throw error;
    } finally {
      if (this.activeNavigationGeneration === generation) {
        this.activeNavigationGeneration = null;
      }
      this.removeSequence(this.inFlightTurnSequences, sequence);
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
        ? linkState.links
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
      element.setAttribute('tabindex', '-1');
      let cleaned = false;
      const cleanupTemporaryTabIndex = () => {
        if (cleaned) return;
        cleaned = true;
        element.removeEventListener('blur', cleanupTemporaryTabIndex);
        if (
          !element.hasAttribute(SAVED_TABINDEX_ATTR) &&
          element.getAttribute('tabindex') === '-1'
        ) {
          element.removeAttribute('tabindex');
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

  private beginLocationOperation(userNavigation: boolean, isPageTurn = false): number {
    this.cancelPendingSelections();
    this.locationGeneration += 1;
    this.standaloneAbortGeneration = null;
    this.initialRestoreReportedCfi = null;
    this.cancelPendingInternalDisplays();
    if (!isPageTurn) {
      this.cancelPendingPageTurns();
      for (let i = this.pendingReports.length - 1; i >= 0; i -= 1) {
        if (this.pendingReports[i]?.turnSequence === 0) {
          this.pendingReports.splice(i, 1);
        }
      }
    }
    if (userNavigation) {
      this.initialDisplayTarget = null;
    }
    this.reflowAnchorCfi = null;
    this.illustrationGeneration += 1;
    this.activeJump = null;
    this.pendingJumpOperation = null;
    this.settledJumpLocation = null;
    this.pendingLinkOperation = null;
    if (userNavigation) {
      const hadPending = this.hasPendingTurnSequence();
      if (!isPageTurn) {
        this.dispatchedTurnSequence = this.turnSequence;
        this.resolvedTurnSequence = this.turnSequence;
        this.queuedReportTurnSequence = this.turnSequence;
        this.pageTurnTargetSequence = this.turnSequence;
      }
      this.turnSequence += 1;
      if (isPageTurn) {
        this.pageTurnTargetSequence = this.turnSequence;
      }
      this.userNavigationOrigin = 'navigation';
      if (!hadPending || !this.userNavigationStartCfi) {
        this.userNavigationStartCfi = this.resolveCurrentLocation()?.start.cfi ?? null;
      }
    } else {
      this.dispatchedTurnSequence = this.turnSequence;
      this.resolvedTurnSequence = this.turnSequence;
      this.queuedReportTurnSequence = this.turnSequence;
      this.pageTurnTargetSequence = this.turnSequence;
      this.pendingReports.length = 0;
      this.resetUserNavigationMetadata();
      this.flushPendingViewportResize();
    }
    return this.locationGeneration;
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

    const previousAbort = this.activeDisplayAbort;
    this.activeDisplayAbort = null;
    this.cancelPendingSelections();
    this.locationGeneration += 1;
    this.standaloneAbortGeneration = null;
    this.pendingAbortRestoreCfi = null;
    this.cancelPendingInternalDisplays();
    this.cancelPendingPageTurns();
    this.activePageTurnGeneration = this.locationGeneration;
    this.initialDisplayTarget = null;
    this.illustrationGeneration += 1;
    this.reflowAnchorCfi = null;
    this.activeJump = null;
    this.pendingJumpOperation = null;
    this.settledJumpLocation = null;
    this.clearUserNavigationState();
    previousAbort?.abort();
    if (driveDisplay) {
      this.flushPendingViewportResize();
    }
    this.nextLinkOperationId += 1;
    const operation: PendingLinkOperation = {
      id: this.nextLinkOperationId,
      generation: this.locationGeneration,
      startCfi: originCfi,
      destinationHref: linkHref,
      resolvedTarget,
      targetSectionHref,
      targetFragment,
      returnTarget: {
        cfi: originCfi,
        href: originHref,
        ...(linkId ? { linkId } : {}),
        ...(linkCfi ? { linkCfi } : {}),
        ...(linkHref ? { linkHref } : {}),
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

  private hasPendingTurnSequence(): boolean {
    return this.resolvedTurnSequence < this.turnSequence;
  }

  private hasPendingPageTurn(): boolean {
    return this.resolvedTurnSequence < this.pageTurnTargetSequence;
  }

  private resetUserNavigationMetadata(): void {
    this.userNavigationStartCfi = null;
    this.lastReportedUserCfi = null;
    this.userNavigationOrigin = 'navigation';
  }

  private advanceResolvedTurnSequence(sequence: number): void {
    if (sequence > this.resolvedTurnSequence) {
      this.resolvedTurnSequence = sequence;
    }
    if (!this.hasPendingTurnSequence()) {
      this.queuedReportTurnSequence = this.turnSequence;
      this.pageTurnTargetSequence = this.resolvedTurnSequence;
      this.resetUserNavigationMetadata();
    }
  }

  private removeSequence(list: number[], sequence: number): void {
    const index = list.indexOf(sequence);
    if (index !== -1) list.splice(index, 1);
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

  private abortInFlightDisplay(): void {
    const previousAbort = this.activeDisplayAbort;
    this.activeDisplayAbort = null;
    this.locationGeneration += 1;
    this.standaloneAbortGeneration = null;
    this.clearUserNavigationState();
    this.pendingLinkOperation = null;
    this.activeJump = null;
    this.pendingJumpOperation = null;
    this.cancelPendingInternalDisplays();
    this.cancelPendingPageTurns();
    previousAbort?.abort();
  }

  private async runAbortableDisplay<T>(
    userNavigation: boolean,
    externalSignal: AbortSignal | undefined,
    work: (context: ActiveDisplayContext) => Promise<T>,
    onAborted: () => T,
    origin: 'navigation' | 'search' = 'navigation',
  ): Promise<T> {
    if (externalSignal?.aborted || !this.rendition) return onAborted();
    if (userNavigation && (this.pendingLayoutSync || this.pendingManagerResize)) {
      this.pageTurnTargetSequence = this.resolvedTurnSequence;
      this.flushPendingViewportResize();
    }
    const previousAbort = this.activeDisplayAbort;
    this.activeDisplayAbort = null;
    const generation = this.beginLocationOperation(userNavigation, false);
    const sequence = userNavigation ? this.turnSequence : 0;
    if (userNavigation) {
      this.inFlightTurnSequences.push(sequence);
      this.userNavigationOrigin = origin;
      this.activeNavigationGeneration = generation;
    }
    this.cancelPendingPageTurns();
    previousAbort?.abort();
    const controller = new AbortController();
    this.activeDisplayAbort = controller;
    const forwardAbort = () => {
      if (this.isCurrentLocationOperation(generation)) {
        this.locationGeneration += 1;
        this.standaloneAbortGeneration = this.locationGeneration;
        this.removeSequence(this.inFlightTurnSequences, sequence);
        this.clearUserNavigationState();
        this.pendingLinkOperation = null;
        this.cancelPendingInternalDisplays();
        this.cancelPendingPageTurns();
      }
      controller.abort();
    };
    externalSignal?.addEventListener('abort', forwardAbort, { once: true });
    const isAborted = () =>
      controller.signal.aborted ||
      Boolean(externalSignal?.aborted) ||
      !this.isCurrentLocationOperation(generation);
    const prevAbortOnResize = this.inFlightDisplayAbortOnResize;
    this.inFlightDisplayAbortOnResize = true;
    this.inFlightDisplayCount += 1;
    try {
      const result = await work({ generation, signal: controller.signal, isAborted });
      if (isAborted()) {
        if (
          userNavigation &&
          this.isCurrentLocationOperation(generation) &&
          sequence === this.turnSequence
        ) {
          this.clearUserNavigationState();
        }
        return onAborted();
      }
      const resolvedMissing =
        result === 'missing' ||
        (typeof result === 'object' &&
          result !== null &&
          'status' in result &&
          (result as { status?: unknown }).status === 'missing');
      if (resolvedMissing && this.isCurrentLocationOperation(generation)) {
        if (userNavigation && sequence === this.turnSequence) {
          this.clearUserNavigationState();
        }
        const restoreCfi = this.pendingAbortRestoreCfi;
        if (restoreCfi && !this.destroying && !this.destroyed && this.rendition) {
          const hasViewsFn =
            typeof (this.rendition as unknown as ExpandableRendition).views === 'function';
          const viewsEmpty = hasViewsFn && this.getRenderedViews().length === 0;
          const managerCfi = viewsEmpty ? null : this.getManagerStartCfi();
          if (viewsEmpty || (managerCfi !== null && managerCfi !== restoreCfi)) {
            this.preserveCfi(restoreCfi, generation, true);
          }
        }
      } else if (userNavigation && this.isCurrentLocationOperation(generation)) {
        this.finishImmediateUserNavigation(generation, sequence);
      }
      return result;
    } catch (error) {
      if (this.spineSanitizerError) throw this.spineSanitizerError;
      if (isAborted() || isAbortedViewDisplayError(error)) {
        if (
          userNavigation &&
          this.isCurrentLocationOperation(generation) &&
          sequence === this.turnSequence
        ) {
          this.clearUserNavigationState();
        }
        return onAborted();
      }
      if (
        userNavigation &&
        this.isCurrentLocationOperation(generation) &&
        sequence === this.turnSequence
      ) {
        this.clearUserNavigationState();
      }
      throw error;
    } finally {
      externalSignal?.removeEventListener('abort', forwardAbort);
      if (userNavigation) {
        if (this.activeNavigationGeneration === generation) {
          this.activeNavigationGeneration = null;
        }
        this.removeSequence(this.inFlightTurnSequences, sequence);
      }
      this.inFlightDisplayCount = Math.max(0, this.inFlightDisplayCount - 1);
      if (this.inFlightDisplayCount === 0) {
        this.inFlightDisplayAbortOnResize = false;
      } else {
        this.inFlightDisplayAbortOnResize = prevAbortOnResize;
      }
      if (this.activeDisplayAbort === controller) {
        this.activeDisplayAbort = null;
      }
      if (this.inFlightDisplayCount === 0 && !this.hasPendingPageTurn()) {
        this.flushPendingViewportResize();
      }
    }
  }

  private getRenditionQueueList(rendition: Rendition): QueuedRenditionTask[] | null {
    const queue = (rendition as unknown as ExpandableRendition).q?._q;
    return Array.isArray(queue) ? queue : null;
  }

  private resolveTargetSectionHref(target: string | undefined): string | null {
    if (!target) return null;
    if (target.startsWith('epubcfi(')) {
      const CfiClass = getEpubCfiConstructor(this.rendition);
      const parsed = CfiClass ? parseRuntimeCfi(target, CfiClass) : null;
      if (parsed) {
        return this.resolveSpineSectionForCfi(parsed)?.href ?? null;
      }
      const spineMatch = target.match(/^epubcfi\(\/6\/(\d+)!/);
      if (spineMatch?.[1]) {
        const spineIndex = Math.floor(Number(spineMatch[1]) / 2) - 1;
        return this.getSpine().sections[spineIndex]?.href ?? null;
      }
      return null;
    }
    return this.findSpineSectionByHref(target)?.href ?? (normalizeSpineHref(target) || null);
  }

  private getManagerLocationStart(): Location['start'] | null {
    const internal = this.rendition as unknown as {
      manager?: { currentLocation?: () => unknown };
      located?: (location: unknown) => Location | undefined;
    } | null;
    if (
      typeof internal?.manager?.currentLocation !== 'function' ||
      typeof internal.located !== 'function'
    ) {
      return null;
    }
    try {
      const raw = internal.manager.currentLocation();
      if (!raw || typeof (raw as { then?: unknown }).then === 'function') return null;
      return internal.located(raw)?.start ?? null;
    } catch {
      return null;
    }
  }

  private getManagerStartCfi(): string | null {
    return this.getManagerLocationStart()?.cfi ?? null;
  }

  private getCurrentLocationStart(): Location['start'] | null {
    const known = this.current?.start ?? this.rendition?.location?.start ?? null;
    if (
      known &&
      (!this.hasPendingTurnSequence() ||
        this.inFlightDisplayCount > 0 ||
        this.pendingAbortRestoreCfi !== null)
    ) {
      return known;
    }
    const liveStart = this.getManagerLocationStart();
    return liveStart ?? known;
  }

  private isManagerShowingAbortedDisplay(baselineCfi: string): boolean {
    if (this.abortedDisplayGuards.size === 0) return false;
    const managerStart = this.getManagerLocationStart();
    if (!managerStart || managerStart.cfi === baselineCfi) return false;
    const managerHref = normalizeSpineHref(managerStart.href ?? '');
    const baselineHref = normalizeSpineHref(this.current?.start.href ?? '');
    for (const guard of this.abortedDisplayGuards) {
      if (
        (typeof guard.target === 'string' &&
          guard.target.length > 0 &&
          managerStart.cfi === guard.target) ||
        (guard.collapsedTargetCfi !== null && managerStart.cfi === guard.collapsedTargetCfi)
      ) {
        return true;
      }
      if (
        guard.targetSectionHref &&
        managerHref &&
        managerHref === normalizeSpineHref(guard.targetSectionHref) &&
        managerHref !== baselineHref
      ) {
        return true;
      }
    }
    return false;
  }

  private pageSpanContainsCfi(startCfi: string, endCfi: string, candidateCfi: string): boolean {
    const CfiClass = getEpubCfiConstructor(this.rendition);
    if (CfiClass) {
      try {
        const comparator = new CfiClass();
        return (
          comparator.compare(candidateCfi, startCfi) >= 0 &&
          comparator.compare(candidateCfi, endCfi) <= 0
        );
      } catch {
        return false;
      }
    }
    const afterStart = compareFallbackCfi(candidateCfi, startCfi);
    const beforeEnd = compareFallbackCfi(candidateCfi, endCfi);
    return afterStart !== null && beforeEnd !== null && afterStart >= 0 && beforeEnd <= 0;
  }

  private findMatchingAbortedDisplayGuard(location: Location): AbortedDisplayGuard | null {
    if (this.abortedDisplayGuards.size === 0) return null;
    const incomingCfi = location.start?.cfi ?? '';
    const incomingHref = normalizeSpineHref(location.start?.href ?? '');
    const currentCfi = this.current?.start.cfi ?? null;
    const currentHref = normalizeSpineHref(this.current?.start.href ?? '');
    const hasCurrentExpectedDisplay =
      this.activeDisplayTarget !== null && this.activeDisplayGeneration === this.locationGeneration;
    const isActiveLinkOp =
      this.pendingLinkOperation !== null &&
      this.pendingLinkOperation.generation === this.locationGeneration;
    const activePageTurnOrLink =
      isActiveLinkOp ||
      this.activePageTurnGeneration === this.locationGeneration ||
      this.hasPendingPageTurn();
    const expectedTarget = hasCurrentExpectedDisplay ? this.activeDisplayTarget : null;
    const expectedSectionHref = hasCurrentExpectedDisplay
      ? normalizeSpineHref(this.activeDisplaySectionHref ?? '')
      : '';

    for (const guard of this.abortedDisplayGuards) {
      const baselineCfi = currentCfi ?? guard.preDisplayCfi;
      const baselineHref =
        currentHref ||
        guard.preDisplayHref ||
        normalizeSpineHref(guard.preDisplayLocation?.start.href ?? '');
      if (baselineCfi && incomingCfi === baselineCfi) continue;

      if (
        guard.standaloneAbort &&
        this.isCurrentLocationOperation(guard.abortedAtGeneration) &&
        baselineCfi &&
        incomingCfi !== baselineCfi
      ) {
        return guard;
      }

      if (
        expectedTarget !== null &&
        (expectedTarget === (guard.target ?? '') ||
          (guard.collapsedTargetCfi !== null &&
            collapseCfiRangeToStart(expectedTarget) === guard.collapsedTargetCfi))
      ) {
        continue;
      }

      const matchesTargetCfi =
        (typeof guard.target === 'string' &&
          guard.target.length > 0 &&
          incomingCfi === guard.target) ||
        (guard.collapsedTargetCfi !== null && incomingCfi === guard.collapsedTargetCfi);
      if (matchesTargetCfi) {
        if (guard.settled && this.hasPendingTurnSequence() && this.inFlightDisplayCount === 0) {
          continue;
        }
        return guard;
      }

      const baselineSpineIndex =
        this.current?.start.index ?? guard.preDisplayLocation?.start.index ?? null;
      const incomingSpineIndex = location.start?.index;
      const plausiblePageTurnTarget =
        activePageTurnOrLink &&
        (isActiveLinkOp ||
          typeof baselineSpineIndex !== 'number' ||
          typeof incomingSpineIndex !== 'number' ||
          Math.abs(incomingSpineIndex - baselineSpineIndex) <= 1);

      if (
        !plausiblePageTurnTarget &&
        guard.targetSectionHref &&
        incomingHref &&
        incomingHref === normalizeSpineHref(guard.targetSectionHref) &&
        baselineHref &&
        incomingHref !== baselineHref &&
        expectedSectionHref !== incomingHref
      ) {
        if (guard.settled && this.hasPendingTurnSequence() && this.inFlightDisplayCount === 0) {
          continue;
        }
        return guard;
      }

      if (
        !guard.settled &&
        !activePageTurnOrLink &&
        guard.targetSectionHref &&
        incomingHref &&
        incomingHref === normalizeSpineHref(guard.targetSectionHref) &&
        baselineCfi &&
        baselineHref &&
        incomingHref === baselineHref &&
        expectedSectionHref !== incomingHref &&
        (!location.end?.cfi ||
          !this.pageSpanContainsCfi(location.start.cfi, location.end.cfi, baselineCfi))
      ) {
        return guard;
      }
    }
    return null;
  }

  private reconcileLateAbortedDisplay(rendition: Rendition, guard: AbortedDisplayGuard): void {
    if (this.destroying || this.rendition !== rendition) return;
    if (this.inFlightDisplayCount > 0 || this.hasPendingUserNavigation()) return;
    const restoreLocation = this.current ?? guard.preDisplayLocation;
    const restoreCfi = restoreLocation?.start.cfi ?? guard.preDisplayCfi;
    if (!restoreCfi) return;
    const renditionCfi = rendition.location?.start?.cfi ?? null;
    const managerCfi = this.getManagerStartCfi();
    const locationMutated = renditionCfi !== null && renditionCfi !== restoreCfi;
    const viewMutated =
      (managerCfi !== null && managerCfi !== restoreCfi) ||
      (typeof (rendition as unknown as ExpandableRendition).views === 'function' &&
        this.getRenderedViews().length === 0 &&
        guard.preDisplayCfi !== null);
    if (locationMutated && restoreLocation) {
      setWritableRenditionLocation(rendition, restoreLocation);
    }
    if (
      (locationMutated || viewMutated) &&
      guard.restoredAtGeneration !== this.locationGeneration
    ) {
      guard.restoredAtGeneration = this.locationGeneration;
      this.preserveCfi(restoreCfi, this.locationGeneration, viewMutated);
    }
  }

  private scheduleAbortedGuardSettlement(guard: AbortedDisplayGuard): void {
    const finalize = () => {
      setTimeout(() => {
        guard.settled = true;
        if (this.abortedDisplayGuards.size > 8) {
          for (const item of [...this.abortedDisplayGuards]) {
            if (item.settled) {
              this.abortedDisplayGuards.delete(item);
              if (this.abortedDisplayGuards.size <= 8) break;
            }
          }
        }
      }, 0);
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => finalize());
    } else {
      finalize();
    }
  }

  private async awaitRenditionDisplay(
    target?: string,
    signal?: AbortSignal,
    generation = this.locationGeneration,
  ): Promise<void> {
    const rendition = this.rendition;
    if (!rendition) throw new Error('Reader is not open.');
    if (signal?.aborted || !this.isCurrentLocationOperation(generation)) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const sequenceAtEnqueue = this.hasPendingTurnSequence() ? this.turnSequence : 0;
    const preDisplayStart = this.getCurrentLocationStart();
    const preDisplayCfi = preDisplayStart?.cfi ?? null;
    const preDisplayHref = normalizeSpineHref(preDisplayStart?.href ?? '');
    const preDisplayLocation = this.current ?? rendition.location ?? null;
    const hadRenderedViewsBefore = this.getRenderedViews().length > 0;
    const collapsedTargetCfi =
      typeof target === 'string' && target.startsWith('epubcfi(')
        ? collapseCfiRangeToStart(target)
        : null;
    const targetSectionHref = this.resolveTargetSectionHref(target);

    for (const existing of [...this.abortedDisplayGuards]) {
      if (
        existing.target === target ||
        (collapsedTargetCfi !== null && existing.collapsedTargetCfi === collapsedTargetCfi)
      ) {
        this.abortedDisplayGuards.delete(existing);
      }
    }
    this.pendingAbortRestoreCfi = null;
    this.activeDisplayGeneration = generation;
    this.activeDisplayTarget = target ?? '';
    this.activeDisplaySectionHref = targetSectionHref;

    const canListenForError =
      typeof rendition.on === 'function' && typeof rendition.off === 'function';
    const hasManagerDisplay =
      typeof (rendition as unknown as ExpandableRendition).manager?.display === 'function';
    let onError: ((error: unknown) => void) | null = null;
    let onDisplayed: (() => void) | null = null;
    let guard: AbortedDisplayGuard | null = null;
    let queuedEntry: QueuedRenditionTask | null = null;
    let queueList: QueuedRenditionTask[] | null = null;
    let displayTaskStarted = false;

    const isAbortedNow = () =>
      Boolean(signal?.aborted) || !this.isCurrentLocationOperation(generation);

    const opState: ActiveRenditionDisplay = {
      target,
      generation,
      isAborted: () => guard !== null || isAbortedNow(),
      shouldSuppressReportLocation: () => displayTaskStarted && (guard !== null || isAbortedNow()),
      managerPromises: [],
      pendingViews: new Set(),
    };

    const cancelQueuedWork = (): boolean => {
      if (queueList && queuedEntry && !displayTaskStarted) {
        const index = queueList.indexOf(queuedEntry);
        if (index >= 0) {
          queueList.splice(index, 1);
          queuedEntry.deferred?.resolve?.(undefined);
          return true;
        }
      }
      if (queueList && displayTaskStarted) {
        for (let i = queueList.length - 1; i >= 0; i -= 1) {
          const item = queueList[i];
          if (
            item?.task?.name === 'reportedLocation' ||
            item?.task?.name === 'bound reportedLocation'
          ) {
            queueList.splice(i, 1);
            item.dropPendingReport?.();
            item.deferred?.resolve?.(undefined);
          }
        }
      }
      return false;
    };

    const registerAbort = (): AbortedDisplayGuard => {
      if (guard) return guard;
      const standaloneAbort =
        !this.destroying && this.standaloneAbortGeneration === this.locationGeneration;
      const abortedAtGeneration = this.locationGeneration;
      const cancelledBeforeStart = cancelQueuedWork();
      guard = {
        target,
        collapsedTargetCfi,
        targetSectionHref,
        preDisplayCfi,
        preDisplayHref,
        preDisplayLocation,
        abortedAtGeneration,
        standaloneAbort,
        restoredAtGeneration: null,
        settled: cancelledBeforeStart,
      };
      if (!cancelledBeforeStart) {
        this.abortedDisplayGuards.add(guard);
      }
      if (this.rendition === rendition) {
        const shouldClearManager =
          (standaloneAbort && this.pendingViewWaits.size > 0) || opState.pendingViews.size > 0;
        if (shouldClearManager) {
          (rendition as unknown as ExpandableRendition).manager?.clear?.();
        }
        for (const abortView of [...opState.pendingViews]) {
          abortView();
        }
        if (
          !cancelledBeforeStart &&
          displayTaskStarted &&
          preDisplayCfi &&
          hadRenderedViewsBefore
        ) {
          const viewsEmpty = this.getRenderedViews().length === 0;
          const managerAfterAbort = viewsEmpty ? null : this.getManagerStartCfi();
          if (viewsEmpty || (managerAfterAbort !== null && managerAfterAbort !== preDisplayCfi)) {
            this.pendingAbortRestoreCfi = this.current?.start.cfi ?? preDisplayCfi;
          }
        }
        if (
          standaloneAbort &&
          !cancelledBeforeStart &&
          displayTaskStarted &&
          preDisplayCfi &&
          hadRenderedViewsBefore
        ) {
          queueMicrotask(() => {
            if (
              this.destroying ||
              !this.isCurrentLocationOperation(abortedAtGeneration) ||
              !guard ||
              guard.restoredAtGeneration === abortedAtGeneration
            ) {
              return;
            }
            if (preDisplayLocation) {
              setWritableRenditionLocation(rendition, preDisplayLocation);
            }
            const viewsEmpty = this.getRenderedViews().length === 0;
            const managerStartCfi = viewsEmpty ? null : this.getManagerStartCfi();
            if (viewsEmpty || (managerStartCfi !== null && managerStartCfi !== preDisplayCfi)) {
              guard.restoredAtGeneration = abortedAtGeneration;
              this.preserveCfi(preDisplayCfi, abortedAtGeneration, true);
            }
          });
        }
      }
      return guard;
    };

    const onSignalAbort = () => {
      registerAbort();
    };
    signal?.addEventListener('abort', onSignalAbort, { once: true });
    if (canListenForError && !hasManagerDisplay) {
      onDisplayed = () => {
        if (!opState.shouldSuppressReportLocation()) return;
        this.suppressAbortedReportLocation = true;
        queueMicrotask(() => {
          this.suppressAbortedReportLocation = false;
        });
      };
      rendition.on('displayed', onDisplayed);
    }

    try {
      await this.runDisplayOperation(async () => {
        const invoke = () => {
          queueList = this.getRenditionQueueList(rendition);
          if (!queueList && this.isCurrentLocationOperation(generation) && sequenceAtEnqueue > 0) {
            this.enqueueNavigationDispatchMarker(generation, sequenceAtEnqueue);
          }
          const lengthBefore = queueList ? queueList.length : 0;
          const previousExecuting = this.executingRenditionDisplay;
          const prevEnqueuing = this.enqueuingAwaitedDisplay;
          const prevOwnedOnInvoke = this.currentDisplayOwnedBySession;
          this.executingRenditionDisplay = opState;
          this.enqueuingAwaitedDisplay = true;
          if (!queueList) {
            this.currentDisplayOwnedBySession = true;
          }
          const isSyncNav = this.activeNavigationGeneration === generation;
          if (isSyncNav) this.synchronousNavigationDepth += 1;
          let rawPromise: Promise<unknown>;
          try {
            rawPromise = target === undefined ? rendition.display() : rendition.display(target);
          } finally {
            if (isSyncNav) {
              this.synchronousNavigationDepth = Math.max(0, this.synchronousNavigationDepth - 1);
            }
            if (!queueList) {
              this.currentDisplayOwnedBySession = prevOwnedOnInvoke;
            }
            this.enqueuingAwaitedDisplay = prevEnqueuing;
            this.executingRenditionDisplay = previousExecuting;
          }
          const markNavigationDispatched = () => {
            if (
              this.isCurrentLocationOperation(generation) &&
              sequenceAtEnqueue > 0 &&
              this.hasPendingTurnSequence()
            ) {
              this.userNavigationStartCfi =
                this.readCurrentRenditionLocation()?.start.cfi ??
                this.current?.start.cfi ??
                this.rendition?.location?.start.cfi ??
                this.userNavigationStartCfi;
              if (sequenceAtEnqueue > this.dispatchedTurnSequence) {
                this.dispatchedTurnSequence = sequenceAtEnqueue;
              }
            }
          };
          if (queueList && queueList.length > lengthBefore) {
            queuedEntry = queueList[queueList.length - 1] ?? null;
            const originalTask = queuedEntry?.task;
            if (queuedEntry && typeof originalTask === 'function') {
              queuedEntry.task = (...args: unknown[]) => {
                if (opState.isAborted()) {
                  return undefined;
                }
                displayTaskStarted = true;
                markNavigationDispatched();
                const priorExecuting = this.executingRenditionDisplay;
                const prevOwned = this.currentDisplayOwnedBySession;
                this.executingRenditionDisplay = opState;
                this.currentDisplayOwnedBySession = true;
                try {
                  return originalTask.apply(rendition, args);
                } finally {
                  this.currentDisplayOwnedBySession = prevOwned;
                  this.executingRenditionDisplay = priorExecuting;
                }
              };
            }
          } else {
            displayTaskStarted = true;
            if (queueList) {
              markNavigationDispatched();
            }
          }
          const waitForUnderlyingSettlement = async (): Promise<void> => {
            try {
              await Promise.resolve(rawPromise);
            } catch {
              // Handled by caller or abort guard below.
            }
            let seen = 0;
            while (seen < opState.managerPromises.length) {
              const batch = opState.managerPromises.slice(seen);
              seen = opState.managerPromises.length;
              await Promise.allSettled(batch);
            }
          };
          void waitForUnderlyingSettlement().then(() => {
            if (onDisplayed && canListenForError) {
              rendition.off('displayed', onDisplayed);
              onDisplayed = null;
            }
            const activeGuard = guard ?? (isAbortedNow() ? registerAbort() : null);
            if (!activeGuard || activeGuard.settled) return;
            this.reconcileLateAbortedDisplay(rendition, activeGuard);
            this.scheduleAbortedGuardSettlement(activeGuard);
          });
          return rawPromise;
        };
        if (!canListenForError) {
          await raceWithAbort(invoke, signal);
          return;
        }
        const errorPromise = new Promise<never>((_, reject) => {
          onError = (error: unknown) => {
            if (isAbortedViewDisplayError(error) && !opState.isAborted()) {
              return;
            }
            if (
              this.destroyed &&
              this.spineSanitizerError === null &&
              isAbortedSpineSanitizeError(error)
            ) {
              return;
            }
            reject(error instanceof Error ? error : new Error('Failed to display EPUB section.'));
          };
          rendition.on('displayError', onError);
        });
        await raceWithAbort(async () => {
          const displayPromise = invoke();
          void Promise.resolve(displayPromise).catch(() => {});
          await Promise.race([displayPromise, errorPromise]);
        }, signal);
      });
      if (isAbortedNow()) registerAbort();
    } catch (error) {
      if (isAbortedNow()) registerAbort();
      throw error;
    } finally {
      signal?.removeEventListener('abort', onSignalAbort);
      if (onError && canListenForError) rendition.off('displayError', onError);
      if (onDisplayed && canListenForError && !displayTaskStarted) {
        rendition.off('displayed', onDisplayed);
        onDisplayed = null;
      }
    }
  }

  private cancelPendingInternalDisplays(): void {
    if (this.pendingInternalDisplayCancels.size === 0) return;
    for (const cancel of [...this.pendingInternalDisplayCancels]) {
      cancel();
    }
    this.pendingInternalDisplayCancels.clear();
  }

  private cancelPendingPageTurns(): void {
    if (this.pendingPageTurnCancels.size === 0) return;
    for (const cancel of [...this.pendingPageTurnCancels]) {
      cancel();
    }
    this.pendingPageTurnCancels.clear();
  }

  private runInternalRenditionDisplay<T>(work: () => Promise<T>): Promise<T> {
    this.internalDisplayDepth += 1;
    return this.runDisplayOperation(work).finally(() => {
      this.internalDisplayDepth = Math.max(0, this.internalDisplayDepth - 1);
    });
  }

  private enqueueGuardedInternalDisplay(
    target: string | undefined,
    generation: number,
    options?: {
      allowWhileUserNavigationPending?: boolean;
      suppressReportLocation?: boolean;
    },
  ): Promise<boolean> {
    const rendition = this.rendition;
    const allowWhileNavigating = options?.allowWhileUserNavigationPending === true;
    const suppressReport = options?.suppressReportLocation === true;
    const isStale = () =>
      this.destroying ||
      this.rendition !== rendition ||
      !this.isCurrentLocationOperation(generation) ||
      (!allowWhileNavigating && this.hasPendingNavigation());

    if (!rendition || isStale()) {
      return Promise.resolve(false);
    }

    let cancelled = false;
    let taskStarted = false;
    let queuedEntry: QueuedRenditionTask | null = null;
    let queueList: QueuedRenditionTask[] | null = null;
    const hasManagerDisplay =
      typeof (rendition as unknown as ExpandableRendition).manager?.display === 'function';
    const canListen =
      !hasManagerDisplay &&
      typeof rendition.on === 'function' &&
      typeof rendition.off === 'function';
    let onDisplayed: (() => void) | null = null;

    const isAborted = () => cancelled || isStale();

    const opState: ActiveRenditionDisplay = {
      target,
      generation,
      isAborted,
      shouldSuppressReportLocation: () => taskStarted && (suppressReport || isAborted()),
      managerPromises: [],
      pendingViews: new Set(),
    };

    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      this.pendingInternalDisplayCancels.delete(cancel);
      if (queueList && queuedEntry && !taskStarted) {
        const index = queueList.indexOf(queuedEntry);
        if (index >= 0) {
          queueList.splice(index, 1);
          queuedEntry.deferred?.resolve?.(undefined);
        }
      }
      if (queueList && taskStarted) {
        for (let i = queueList.length - 1; i >= 0; i -= 1) {
          const item = queueList[i];
          if (
            item?.task?.name === 'reportedLocation' ||
            item?.task?.name === 'bound reportedLocation'
          ) {
            queueList.splice(i, 1);
            item.dropPendingReport?.();
            item.deferred?.resolve?.(undefined);
          }
        }
      }
      if (this.rendition === rendition) {
        if (opState.pendingViews.size > 0) {
          (rendition as unknown as ExpandableRendition).manager?.clear?.();
        }
        for (const abortView of [...opState.pendingViews]) {
          abortView();
        }
      }
    };

    this.pendingInternalDisplayCancels.add(cancel);

    if (canListen) {
      onDisplayed = () => {
        if (!opState.shouldSuppressReportLocation()) return;
        this.suppressAbortedReportLocation = true;
        queueMicrotask(() => {
          this.suppressAbortedReportLocation = false;
        });
      };
      rendition.on('displayed', onDisplayed);
    }

    return this.runInternalRenditionDisplay(async () => {
      queueList = this.getRenditionQueueList(rendition);
      const lengthBefore = queueList ? queueList.length : 0;
      const previousExecuting = this.executingRenditionDisplay;
      const prevOwnedOnInvoke = this.currentDisplayOwnedBySession;
      this.executingRenditionDisplay = opState;
      if (!queueList) {
        this.currentDisplayOwnedBySession = false;
      }
      let rawPromise: Promise<unknown>;
      try {
        rawPromise = target === undefined ? rendition.display() : rendition.display(target);
      } finally {
        if (!queueList) {
          this.currentDisplayOwnedBySession = prevOwnedOnInvoke;
        }
        this.executingRenditionDisplay = previousExecuting;
      }

      if (queueList && queueList.length > lengthBefore) {
        queuedEntry = queueList[queueList.length - 1] ?? null;
        const originalTask = queuedEntry?.task;
        if (queuedEntry && typeof originalTask === 'function') {
          queuedEntry.task = (...args: unknown[]) => {
            if (isAborted()) {
              return undefined;
            }
            taskStarted = true;
            const activeManager = this.getManager();
            if (!activeManager || !this.isLayoutUpToDate(activeManager)) {
              this.expandActiveViews(rendition);
            }
            const priorExecuting = this.executingRenditionDisplay;
            const prevOwned = this.currentDisplayOwnedBySession;
            this.executingRenditionDisplay = opState;
            this.currentDisplayOwnedBySession = false;
            this.internalDisplayDepth += 1;
            try {
              return originalTask.apply(rendition, args);
            } finally {
              this.internalDisplayDepth = Math.max(0, this.internalDisplayDepth - 1);
              this.currentDisplayOwnedBySession = prevOwned;
              this.executingRenditionDisplay = priorExecuting;
            }
          };
        }
      } else {
        taskStarted = true;
      }

      if (isAborted()) {
        cancel();
        return false;
      }

      try {
        await Promise.resolve(rawPromise);
        let seen = 0;
        while (seen < opState.managerPromises.length) {
          const batch = opState.managerPromises.slice(seen);
          seen = opState.managerPromises.length;
          await Promise.allSettled(batch);
        }
        return taskStarted && !isAborted();
      } finally {
        this.pendingInternalDisplayCancels.delete(cancel);
        if (onDisplayed && canListen) {
          rendition.off('displayed', onDisplayed);
          onDisplayed = null;
        }
      }
    });
  }

  private preserveCfi(cfi: string, generation: number, isAbortRecovery = false): void {
    const rendition = this.rendition;
    if (!rendition || !this.isCurrentLocationOperation(generation) || this.hasPendingNavigation()) {
      return;
    }
    this.settledJumpLocation = null;
    this.cancelPendingInternalDisplays();
    if (isAbortRecovery) {
      this.pendingAbortRestoreCfi = cfi;
    }
    const manager = this.getManager();
    if (!manager || !this.isLayoutUpToDate(manager)) {
      this.expandActiveViews(rendition);
    }
    this.syncVisibleColumnLinks();
    const displayPromise = this.enqueueGuardedInternalDisplay(cfi, generation);
    this.trackReflowDisplayPromise(rendition, displayPromise);
    void displayPromise
      .then((completed) => {
        if (completed && this.pendingAbortRestoreCfi === cfi) {
          this.pendingAbortRestoreCfi = null;
        }
      })
      .catch(() => {
        // The current passage may disappear while a reflow is being applied.
      });
  }

  private findSpineSectionByHref(href: string): SpineSection | null {
    const clean = normalizeSpineHref(href);
    if (!clean) return null;
    const { sections, indexes } = this.getSpine();
    const candidates = [clean];
    try {
      const decoded = decodeURIComponent(clean);
      if (decoded !== clean) candidates.push(decoded);
    } catch {
      // Ignore malformed URI escapes.
    }
    const encoded = encodeURI(clean);
    if (encoded !== clean) candidates.push(encoded);

    for (const candidate of candidates) {
      const index = indexes.get(candidate);
      if (index !== undefined) return sections[index] ?? null;
    }
    const spine = this.book.spine as unknown as {
      get?: (target: string) => SpineSection | null;
    };
    if (typeof spine?.get === 'function') {
      const found = spine.get(clean);
      if (found && typeof found.href === 'string') return found;
    }
    return null;
  }

  private resolveSpineSectionForCfi(
    parsed: RuntimeParsedCfi,
    fallbackHref?: string,
  ): SpineSection | null {
    if (fallbackHref) {
      const byHref = this.findSpineSectionByHref(fallbackHref);
      if (byHref) return byHref;
    }
    const { sections } = this.getSpine();
    const spineStep = parsed.base.steps[1];
    if (spineStep?.id) {
      const byId = sections.find(
        (section) => section.id === spineStep.id || section.idref === spineStep.id,
      );
      if (byId) return byId;
      const atPos = sections[parsed.spinePos];
      if (atPos && !atPos.id && !atPos.idref) return atPos;
      return null;
    }
    return sections[parsed.spinePos] ?? null;
  }

  private getRenderedViews(): RenderedEpubView[] {
    const rendition = this.rendition as unknown as {
      views?: () => { forEach?: (visit: (view: RenderedEpubView) => void) => void };
    } | null;
    if (!rendition || typeof rendition.views !== 'function') return [];
    const collection = rendition.views();
    if (!collection || typeof collection.forEach !== 'function') return [];
    const rendered: RenderedEpubView[] = [];
    collection.forEach((view) => {
      if (!view || view.displayed === false || !view.contents?.document) return;
      const frame = (view.contents as { window?: { frameElement?: unknown } }).window?.frameElement;
      if (frame instanceof Node && this.viewportTarget?.isConnected && !frame.isConnected) {
        return;
      }
      rendered.push(view);
    });
    return rendered;
  }

  private async loadSectionDocument(section: SpineSection): Promise<{
    document: Document;
    cfiBase: string | undefined;
    unloadAfterFailure: () => void;
  } | null> {
    const targetSection = this.findSpineSectionByHref(section.href) ?? section;
    const rendered = this.getRenderedViews().find((view) => view.index === targetSection.index);
    if (rendered?.contents?.document) {
      return {
        document: rendered.contents.document,
        cfiBase: rendered.contents.cfiBase ?? rendered.section?.cfiBase ?? targetSection.cfiBase,
        unloadAfterFailure: () => {},
      };
    }

    const bookLoader = (this.book as unknown as { load?: (url: string) => Promise<Document> }).load;
    if (typeof targetSection.load !== 'function' || typeof bookLoader !== 'function') return null;
    const wasLoaded = Boolean(targetSection.contents && targetSection.document);
    try {
      await targetSection.load(bookLoader.bind(this.book));
      const rawDoc = targetSection.document;
      if (!rawDoc?.documentElement) {
        if (!wasLoaded && typeof targetSection.unload === 'function') targetSection.unload();
        return null;
      }
      const missingHead =
        rawDoc.documentElement.localName.toLowerCase() === 'html' && !rawDoc.querySelector('head');
      const hasBodyUnsafeNodes = Boolean(
        rawDoc.querySelector(
          'body script, body iframe, body object, body embed, body form, body meta[http-equiv]',
        ),
      );
      let document = rawDoc;
      if (missingHead || hasBodyUnsafeNodes) {
        document = rawDoc.cloneNode(true) as Document;
        if (missingHead) {
          const headNode = document.documentElement.namespaceURI
            ? document.createElementNS(document.documentElement.namespaceURI, 'head')
            : document.createElement('head');
          document.documentElement.insertBefore(headNode, document.documentElement.firstChild);
        }
        if (hasBodyUnsafeNodes) {
          document
            .querySelectorAll('script, iframe, object, embed, form, meta[http-equiv]')
            .forEach((node) => node.remove());
        }
      }
      return {
        document,
        cfiBase: targetSection.cfiBase,
        unloadAfterFailure: () => {
          if (!wasLoaded && typeof targetSection.unload === 'function') targetSection.unload();
        },
      };
    } catch {
      if (!wasLoaded && typeof targetSection.unload === 'function') targetSection.unload();
      return null;
    }
  }

  private resolveValidCfi(
    cfi: string,
    fallbackHref?: string,
    isAborted?: () => boolean,
  ): string | null | Promise<string | null> {
    const CfiClass = getEpubCfiConstructor(this.rendition);
    if (!CfiClass) return cfi.trim() || null;
    const parsed = parseRuntimeCfi(cfi, CfiClass);
    if (!parsed) return null;
    const section = this.resolveSpineSectionForCfi(parsed, fallbackHref);
    if (!section) return null;
    return this.loadSectionDocument(section).then((loaded) => {
      if (!loaded) return null;
      if (isAborted?.()) {
        loaded.unloadAfterFailure();
        return null;
      }
      const validated = validateAndClampReadingCfi(
        loaded.document,
        parsed,
        cfi,
        loaded.cfiBase,
        section.index,
        CfiClass,
      );
      if (!validated) {
        loaded.unloadAfterFailure();
        return null;
      }
      return validated;
    });
  }

  private isHighlightCandidateForView(
    annotation: ReaderHighlightInput,
    parsed: RuntimeParsedCfi | null,
    viewIndex: number | null,
    viewHref: string,
    hasCfiClass = true,
  ): { matches: boolean; authoritative: boolean; unscopedFallback?: boolean } {
    if (annotation.href) {
      const byHref = this.findSpineSectionByHref(annotation.href);
      if (!byHref) return { matches: false, authoritative: false };
      const same =
        (viewIndex !== null && byHref.index === viewIndex) ||
        (Boolean(viewHref) && normalizeSpineHref(viewHref) === byHref.href);
      return { matches: same, authoritative: same };
    }
    if (!hasCfiClass) {
      const trimmed = annotation.cfi.trim();
      if (!trimmed) return { matches: false, authoritative: false };
      const fallbackIndex = parseCfiSpineIndex(trimmed);
      if (fallbackIndex === null) {
        return { matches: true, authoritative: false, unscopedFallback: true };
      }
      const same = viewIndex !== null && fallbackIndex === viewIndex;
      return { matches: same, authoritative: false };
    }
    if (!parsed || viewIndex === null) return { matches: false, authoritative: false };
    const targetSection = this.resolveSpineSectionForCfi(parsed);
    const same = Boolean(targetSection && targetSection.index === viewIndex);
    return { matches: same, authoritative: same };
  }

  private collectClaimedSpansForSection(
    doc: Document,
    textMap: DocumentTextMap,
    section: SpineSection,
    cfiBase: string | undefined,
    CfiClass: EpubCfiConstructor,
    excludeAnnotation: ReaderHighlightInput,
  ): { claimedSpans: ClaimedTextSpan[]; ownedCfis: Set<string>; competingBrokenCount: number } {
    const claimedSpans: ClaimedTextSpan[] = [];
    const ownedCfis = new Set<string>();
    const targetExcerpt = excludeAnnotation.excerpt
      ? normalizeWhitespace(excludeAnnotation.excerpt)
      : '';
    let competingBrokenCount = 1;
    for (const other of this.storedHighlights) {
      const sameAnnotation =
        excludeAnnotation.id !== undefined && other.id !== undefined
          ? other.id === excludeAnnotation.id
          : other.cfi === excludeAnnotation.cfi;
      if (sameAnnotation) continue;
      const otherParsed = parseRuntimeCfi(other.cfi, CfiClass);
      if (
        !this.isHighlightCandidateForView(other, otherParsed, section.index, section.href).matches
      ) {
        continue;
      }
      ownedCfis.add(other.cfi.trim());
      const otherTargetSection = otherParsed
        ? this.resolveSpineSectionForCfi(otherParsed, other.href)
        : null;
      const validated =
        otherParsed && otherTargetSection?.index === section.index
          ? validateHighlightRangeInDocument(
              doc,
              otherParsed,
              other,
              cfiBase,
              section.index,
              CfiClass,
            )
          : null;
      if (validated) {
        ownedCfis.add(validated.cfi.trim());
        recordRangeInTextMap(textMap, validated.range, claimedSpans);
      } else if (
        targetExcerpt &&
        other.excerpt &&
        normalizeWhitespace(other.excerpt) === targetExcerpt
      ) {
        competingBrokenCount += 1;
      }
    }
    return { claimedSpans, ownedCfis, competingBrokenCount };
  }

  private async resolveAnnotationInSection(
    annotation: ReaderHighlightInput,
    parsed: RuntimeParsedCfi | null,
    section: SpineSection,
    CfiClass: EpubCfiConstructor,
    isAborted: () => boolean,
  ): Promise<{ cfi: string; repaired: boolean } | null> {
    const loaded = await this.loadSectionDocument(section);
    if (!loaded) return null;
    if (isAborted()) {
      loaded.unloadAfterFailure();
      return null;
    }
    const cfiMatchesSection =
      parsed !== null &&
      this.resolveSpineSectionForCfi(parsed, annotation.href)?.index === section.index;
    const direct =
      parsed && cfiMatchesSection
        ? validateHighlightRangeInDocument(
            loaded.document,
            parsed,
            annotation,
            loaded.cfiBase,
            section.index,
            CfiClass,
          )
        : null;
    if (direct) return { cfi: direct.cfi, repaired: direct.repaired };
    if (annotation.excerpt && normalizeWhitespace(annotation.excerpt)) {
      const textMap = buildDocumentTextMap(loaded.document);
      const { claimedSpans, ownedCfis, competingBrokenCount } = this.collectClaimedSpansForSection(
        loaded.document,
        textMap,
        section,
        loaded.cfiBase,
        CfiClass,
        annotation,
      );
      const matched = findExcerptMatchInDocument(loaded.document, annotation.excerpt, {
        prefix: annotation.prefix,
        suffix: annotation.suffix,
        textMap,
        claimedSpans,
        competingBrokenCount,
        requireUnambiguous: true,
      });
      if (matched && loaded.cfiBase) {
        try {
          const freshCfi = new CfiClass(matched.range, loaded.cfiBase).toString();
          if (!ownedCfis.has(freshCfi.trim())) {
            const repaired =
              freshCfi !== annotation.cfi && annotation.excerpt.length < MAX_STORED_EXCERPT_LENGTH;
            return { cfi: freshCfi, repaired };
          }
        } catch {
          // Fall through and unload temporary section.
        }
      }
    }
    loaded.unloadAfterFailure();
    return null;
  }

  private async findCrossChapterAnnotation(
    annotation: ReaderHighlightInput,
    primarySection: SpineSection | null,
    CfiClass: EpubCfiConstructor,
    isAborted: () => boolean,
  ): Promise<{ section: SpineSection; cfi: string; unloadAfterFailure: () => void } | null> {
    const excerpt = annotation.excerpt ?? '';
    const { sections } = this.getSpine();
    const candidates: Array<{
      section: SpineSection;
      cfi: string;
      score: number;
      unambiguousInSection: boolean;
      unloadAfterFailure: () => void;
    }> = [];
    let totalOccurrences = 0;

    for (const section of sections) {
      if (isAborted()) {
        for (const candidate of candidates) candidate.unloadAfterFailure();
        return null;
      }
      if (primarySection && section.index === primarySection.index) continue;
      const loaded = await this.loadSectionDocument(section);
      if (!loaded) continue;
      if (isAborted()) {
        loaded.unloadAfterFailure();
        for (const candidate of candidates) candidate.unloadAfterFailure();
        return null;
      }
      const textMap = buildDocumentTextMap(loaded.document);
      const { claimedSpans, ownedCfis, competingBrokenCount } = this.collectClaimedSpansForSection(
        loaded.document,
        textMap,
        section,
        loaded.cfiBase,
        CfiClass,
        annotation,
      );
      const matched = findExcerptMatchInDocument(loaded.document, excerpt, {
        prefix: annotation.prefix,
        suffix: annotation.suffix,
        textMap,
        claimedSpans,
        competingBrokenCount,
      });
      if (!matched || !loaded.cfiBase) {
        if (claimedSpans.length > 0) {
          const anyOccurrence = findExcerptMatchInDocument(loaded.document, excerpt, { textMap });
          if (anyOccurrence) totalOccurrences += anyOccurrence.candidateCount;
        }
        loaded.unloadAfterFailure();
        continue;
      }
      totalOccurrences += matched.candidateCount;
      try {
        const freshCfi = new CfiClass(matched.range, loaded.cfiBase).toString();
        if (ownedCfis.has(freshCfi.trim())) {
          loaded.unloadAfterFailure();
          continue;
        }
        candidates.push({
          section,
          cfi: freshCfi,
          score: matched.score,
          unambiguousInSection: matched.unambiguous,
          unloadAfterFailure: loaded.unloadAfterFailure,
        });
      } catch {
        loaded.unloadAfterFailure();
      }
    }

    if (candidates.length === 0) return null;
    let winner = candidates[0]!;
    let bestScore = winner.score;
    let tiedBestCount = 1;
    for (let index = 1; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      if (candidate.score > bestScore) {
        bestScore = candidate.score;
        tiedBestCount = 1;
        winner = candidate;
      } else if (candidate.score === bestScore) {
        tiedBestCount += 1;
      }
    }

    const expectedContextLength =
      (annotation.prefix ? normalizeWhitespace(annotation.prefix).length : 0) +
      (annotation.suffix ? normalizeWhitespace(annotation.suffix).length : 0);
    const minContextScore = Math.max(1, Math.min(4, expectedContextLength));
    const globallyUnambiguous =
      (totalOccurrences === 1 && winner.unambiguousInSection) ||
      (bestScore >= minContextScore && tiedBestCount === 1 && winner.unambiguousInSection);

    for (const candidate of candidates) {
      if (candidate !== winner || !globallyUnambiguous) candidate.unloadAfterFailure();
    }
    return globallyUnambiguous ? winner : null;
  }

  private isRangeUsableOnView(view: RenderedEpubView, cfi: string): boolean {
    if (!view.contents || typeof view.contents.range !== 'function') return false;
    try {
      const resolved = view.contents.range(cfi);
      return Boolean(resolved && !resolved.collapsed);
    } catch {
      return false;
    }
  }

  private recordRepairedHighlight(
    id: string | undefined,
    expectedOriginalCfi: string,
    cfi: string,
    href: string,
  ): boolean {
    if (!id) return false;
    const existing = this.storedHighlights.find((item) => item.id === id);
    if (!existing || existing.cfi !== expectedOriginalCfi) return false;
    const occupied = this.storedHighlights.some(
      (item) =>
        item.id !== id && item.cfi.trim() === cfi.trim() && (!item.href || item.href === href),
    );
    if (occupied) return false;
    this.reportedMissingHighlightIds.delete(id);
    this.storedHighlights = this.storedHighlights.map((item) =>
      item.id === id ? { ...item, cfi, href } : item,
    );
    return true;
  }

  private getCandidateHighlightsForView(
    view: EpubHighlightView,
    state: ActiveHighlightViewState,
  ): ViewHighlightCandidate[] {
    if (this.storedHighlights.length === 0) return [];
    const CfiClass = getEpubCfiConstructor(this.rendition);
    const hasCfiClass = CfiClass !== null;
    if (hasCfiClass && state.sectionIndex === null) return [];
    const viewHref =
      state.sectionHref ||
      view.section?.href ||
      (state.sectionIndex !== null
        ? (this.getSpine().sections[state.sectionIndex]?.href ?? '')
        : '');
    const scoped: ViewHighlightCandidate[] = [];
    const unscoped: ViewHighlightCandidate[] = [];
    for (const annotation of this.storedHighlights) {
      const parsed = CfiClass ? parseRuntimeCfi(annotation.cfi, CfiClass) : null;
      const match = this.isHighlightCandidateForView(
        annotation,
        parsed,
        state.sectionIndex,
        viewHref,
        hasCfiClass,
      );
      if (match.matches) {
        const entry = { annotation, parsed, authoritative: match.authoritative };
        if (match.unscopedFallback) unscoped.push(entry);
        else scoped.push(entry);
      }
    }
    return unscoped.length > 0 ? [...scoped, ...unscoped] : scoped;
  }

  private resolveViewHighlightCfis(
    view: EpubHighlightView,
    state: ActiveHighlightViewState,
    viewCandidates: readonly ViewHighlightCandidate[],
  ): {
    resolvedCfis: string[];
    repaired: Array<{ id: string; cfi: string; href: string }>;
    newlyMissingIds: string[];
  } {
    const contents = view.contents;
    if (!contents?.document || viewCandidates.length === 0) {
      return { resolvedCfis: [], repaired: [], newlyMissingIds: [] };
    }
    const CfiClass = getEpubCfiConstructor(this.rendition);
    if (!CfiClass) {
      const seen = new Set<string>();
      const resolvedCfis: string[] = [];
      for (const { annotation } of viewCandidates) {
        const cfi = annotation.cfi.trim();
        if (!cfi || seen.has(cfi)) continue;
        seen.add(cfi);
        resolvedCfis.push(cfi);
      }
      return { resolvedCfis, repaired: [], newlyMissingIds: [] };
    }
    if (state.sectionIndex === null) {
      return { resolvedCfis: [], repaired: [], newlyMissingIds: [] };
    }

    const viewIndex = state.sectionIndex;
    const spineSection = this.getSpine().sections[viewIndex];
    const viewHref = state.sectionHref || view.section?.href || (spineSection?.href ?? '');
    const cfiBase = contents.cfiBase ?? view.section?.cfiBase ?? spineSection?.cfiBase;
    const renderedView: RenderedEpubView = {
      index: viewIndex,
      ...(view.displayed !== undefined ? { displayed: view.displayed } : {}),
      section:
        cfiBase !== undefined
          ? { index: viewIndex, href: viewHref, cfiBase }
          : { index: viewIndex, href: viewHref },
      contents,
    };

    const claimedSpans: ClaimedTextSpan[] = [];
    let cachedMap: DocumentTextMap | null = null;
    const getTextMap = (): DocumentTextMap => {
      if (!cachedMap) cachedMap = buildDocumentTextMap(contents.document);
      return cachedMap;
    };

    const directResolved = new Map<ReaderHighlightInput, { cfi: string; repaired: boolean }>();
    for (const { annotation, parsed } of viewCandidates) {
      if (!parsed) continue;
      const targetSection = this.resolveSpineSectionForCfi(parsed, annotation.href);
      if (!targetSection || targetSection.index !== viewIndex) continue;
      const validated = validateHighlightRangeInDocument(
        contents.document,
        parsed,
        annotation,
        cfiBase,
        viewIndex,
        CfiClass,
      );
      if (!validated) continue;
      if (this.isRangeUsableOnView(renderedView, validated.cfi)) {
        directResolved.set(annotation, { cfi: validated.cfi, repaired: validated.repaired });
        recordRangeInTextMap(getTextMap(), validated.range, claimedSpans);
      } else if (typeof contents.cfiFromRange === 'function') {
        try {
          const regenerated = contents.cfiFromRange(validated.range);
          if (this.isRangeUsableOnView(renderedView, regenerated)) {
            directResolved.set(annotation, {
              cfi: regenerated,
              repaired: validated.repaired && regenerated !== annotation.cfi,
            });
            recordRangeInTextMap(getTextMap(), validated.range, claimedSpans);
          }
        } catch {
          // Fall back to excerpt search below.
        }
      }
    }

    const brokenExcerptCounts = new Map<string, number>();
    for (const { annotation } of viewCandidates) {
      if (directResolved.has(annotation) || !annotation.excerpt) continue;
      const normalizedExcerpt = normalizeWhitespace(annotation.excerpt);
      if (!normalizedExcerpt) continue;
      brokenExcerptCounts.set(
        normalizedExcerpt,
        (brokenExcerptCounts.get(normalizedExcerpt) ?? 0) + 1,
      );
    }

    const desired = new Set<string>();
    const repaired: Array<{ id: string; cfi: string; href: string }> = [];
    const newlyMissingIds: string[] = [];

    for (const { annotation, authoritative } of viewCandidates) {
      let resolvedCfi: string | null = null;
      let wasRepaired = false;
      const direct = directResolved.get(annotation);
      if (direct) {
        resolvedCfi = direct.cfi;
        wasRepaired = direct.repaired;
      } else if (annotation.excerpt && typeof contents.cfiFromRange === 'function') {
        const normalizedExcerpt = normalizeWhitespace(annotation.excerpt);
        const matched = findExcerptMatchInDocument(contents.document, annotation.excerpt, {
          prefix: annotation.prefix,
          suffix: annotation.suffix,
          textMap: getTextMap(),
          claimedSpans,
          competingBrokenCount: brokenExcerptCounts.get(normalizedExcerpt) ?? 1,
          requireUnambiguous: true,
        });
        if (matched) {
          try {
            const freshCfi = contents.cfiFromRange(matched.range);
            if (!desired.has(freshCfi) && this.isRangeUsableOnView(renderedView, freshCfi)) {
              resolvedCfi = freshCfi;
              wasRepaired =
                annotation.excerpt.length < MAX_STORED_EXCERPT_LENGTH &&
                (freshCfi !== annotation.cfi || annotation.href !== viewHref);
            }
          } catch {
            resolvedCfi = null;
          }
        }
      }

      if (resolvedCfi) {
        desired.add(resolvedCfi);
        if (annotation.id) this.reportedMissingHighlightIds.delete(annotation.id);
        if (wasRepaired && annotation.id && viewHref) {
          repaired.push({ id: annotation.id, cfi: resolvedCfi, href: viewHref });
        }
      } else if (
        authoritative &&
        annotation.id &&
        !this.reportedMissingHighlightIds.has(annotation.id)
      ) {
        this.reportedMissingHighlightIds.add(annotation.id);
        newlyMissingIds.push(annotation.id);
      }
    }

    return { resolvedCfis: [...desired], repaired, newlyMissingIds };
  }

  private getManager(): EpubManagerLike | null {
    const rendition = this.rendition as (Rendition & { manager?: EpubManagerLike }) | null;
    return rendition?.manager ?? null;
  }

  private getAppearanceLayoutSignature(value: Appearance | null = this.appearance): string {
    if (!value) return '';
    return [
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
      const expandableRendition = rendition as unknown as ExpandableRendition;
      const originalReportLocation = rendition.reportLocation.bind(rendition);
      rendition.reportLocation = () => {
        if (this.suppressAbortedReportLocation) {
          return Promise.resolve();
        }
        const ownerOp = this.reportingLocationOwner;
        if (ownerOp?.shouldSuppressReportLocation()) {
          return Promise.resolve();
        }
        const expectedGeneration = ownerOp ? ownerOp.generation : this.locationGeneration;
        if (
          !this.isCurrentLocationOperation(expectedGeneration) &&
          !(ownerOp && this.hasPendingPageTurn())
        ) {
          return Promise.resolve();
        }
        let sequence = 0;
        if (this.queuedReportTurnSequence < this.turnSequence) {
          const nextUnqueued =
            Math.max(this.resolvedTurnSequence, this.queuedReportTurnSequence) + 1;
          sequence =
            this.inFlightTurnSequences.length > 1
              ? Math.min(this.turnSequence, nextUnqueued)
              : this.turnSequence;
          if (sequence > this.queuedReportTurnSequence) {
            this.queuedReportTurnSequence = sequence;
          }
        }
        const reportId = ++this.nextReportId;
        this.pendingReports.push({
          id: reportId,
          turnSequence: sequence,
          generation: expectedGeneration,
        });
        const dropPendingReport = () => {
          const index = this.pendingReports.findIndex((item) => item.id === reportId);
          if (index !== -1) {
            const [removed] = this.pendingReports.splice(index, 1);
            if (removed && removed.turnSequence > 0) {
              this.advanceResolvedTurnSequence(removed.turnSequence);
              this.flushPendingViewportResize();
            }
          }
        };
        const queueList = this.getRenditionQueueList(rendition);
        const lengthBefore = queueList ? queueList.length : 0;
        const result = originalReportLocation();
        if (queueList && queueList.length > lengthBefore) {
          const entry = queueList[queueList.length - 1];
          const originalTask = entry?.task;
          if (entry) {
            entry.dropPendingReport = dropPendingReport;
          }
          if (entry && typeof originalTask === 'function') {
            const canGuardRaf =
              (originalTask.name === 'reportedLocation' ||
                originalTask.name === 'bound reportedLocation') &&
              typeof expandableRendition.manager?.currentLocation === 'function' &&
              typeof expandableRendition.located === 'function' &&
              typeof expandableRendition.emit === 'function';
            const isStaleReport = () =>
              this.destroying ||
              this.destroyed ||
              this.rendition !== rendition ||
              Boolean(ownerOp?.shouldSuppressReportLocation()) ||
              (!this.isCurrentLocationOperation(expectedGeneration) &&
                !(sequence > this.resolvedTurnSequence && this.hasPendingTurnSequence()));
            entry.task = function reportedLocation(...taskArgs: unknown[]) {
              if (isStaleReport()) {
                dropPendingReport();
                return undefined;
              }
              if (!canGuardRaf) {
                return originalTask.apply(rendition, taskArgs);
              }
              const scheduleFrame =
                typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
                  ? (cb: FrameRequestCallback) => window.requestAnimationFrame(cb)
                  : typeof requestAnimationFrame === 'function'
                    ? requestAnimationFrame
                    : (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0);
              scheduleFrame(() => {
                if (isStaleReport()) {
                  dropPendingReport();
                  return;
                }
                const applyLocated = (rawLocation: unknown) => {
                  if (!rawLocation || isStaleReport()) {
                    dropPendingReport();
                    return;
                  }
                  const located = expandableRendition.located!(rawLocation);
                  if (!located || !located.start || !located.end) {
                    dropPendingReport();
                    return;
                  }
                  setWritableRenditionLocation(rendition, located);
                  expandableRendition.emit!('locationChanged', {
                    index: located.start.index,
                    href: located.start.href,
                    start: located.start.cfi,
                    end: located.end.cfi,
                    percentage: located.start.percentage,
                  });
                  expandableRendition.emit!('relocated', located);
                };
                const rawLocation = expandableRendition.manager!.currentLocation!();
                if (
                  rawLocation &&
                  typeof (rawLocation as PromiseLike<unknown>).then === 'function'
                ) {
                  void (rawLocation as PromiseLike<unknown>).then(applyLocated);
                } else {
                  applyLocated(rawLocation);
                }
              });
              return undefined;
            };
          }
        }
        void Promise.resolve(result).then(() => {
          if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(() => queueMicrotask(dropPendingReport));
          } else if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => queueMicrotask(dropPendingReport));
          } else {
            queueMicrotask(dropPendingReport);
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
        this.applyThemeCssToDocument(contents.document, this.themeCss);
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

    for (const methodName of [
      'expand',
      'resizeCheck',
      'scaler',
      'fit',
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
          const result = boundMethod(...args);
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
      !this.isVisualIndexFresh(doc, root, index, probeRange)
    ) {
      index = buildSectionVisualIndex(
        nodes,
        horizontal,
        direction,
        pageSpan,
        captureDocumentLayoutSignature(doc, root),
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
      const startRange =
        mode === 'end'
          ? doc.createRange()
          : findTextStartRangeBinary(minDomEntry.node, start, end, horizontal, direction);
      const endRange =
        mode === 'start'
          ? startRange
          : findTextEndRangeBinary(maxDomEntry.node, start, end, horizontal, direction);
      return { start: startRange, end: endRange };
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

  private isVisualIndexFresh(
    doc: Document,
    root: Element,
    index: SectionVisualIndex,
    probeRange: Range,
  ): boolean {
    if (hasRunningDocumentAnimations(doc)) return false;
    if (index.layoutSignature !== captureDocumentLayoutSignature(doc, root)) return false;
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

    const observeTarget = doc.documentElement ?? entry.root;
    if (typeof MutationObserver === 'function' && observeTarget) {
      const handleRecords = (records: MutationRecord[]) => {
        let shouldInvalidateIndex = false;
        let shouldRebuildNodes = false;
        for (const record of records) {
          if (record.type === 'attributes') {
            const attr = record.attributeName?.toLowerCase() ?? '';
            if (attr === SAVED_TABINDEX_ATTR) continue;
            if (
              attr === 'tabindex' &&
              this.syncingColumnLinksDepth > 0 &&
              !documentStylesMentionTabIndex(doc)
            ) {
              continue;
            }
            shouldInvalidateIndex = true;
            if (attr === 'hidden') {
              shouldRebuildNodes = true;
            }
          } else if (record.type === 'characterData') {
            shouldInvalidateIndex = true;
            const parentTag = record.target.parentElement?.localName.toLowerCase() ?? '';
            if (parentTag !== 'style') {
              shouldRebuildNodes = true;
            }
          } else {
            shouldInvalidateIndex = true;
            shouldRebuildNodes = true;
          }
        }
        if (shouldRebuildNodes) {
          entry.nodesDirty = true;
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
      const docEvents = [
        'load',
        'error',
        'toggle',
        'focusin',
        'focusout',
        'transitionrun',
        'transitionstart',
        'transitionend',
        'transitioncancel',
        'animationstart',
        'animationiteration',
        'animationend',
        'animationcancel',
      ];
      for (const eventName of docEvents) {
        doc.addEventListener(eventName, invalidateIndex, true);
      }
      cleanups.push(() => {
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

  private buildThemeCss(value: Appearance, palette: ResolvedReaderPalette): string {
    const family = getReaderFontStack(value.fontFamily);
    const hyphens = value.hyphenation ? 'auto' : 'none';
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
    const linkSubtreeRule = `a[href], a[href] * { color: ${palette.link} !important; background-color: transparent !important; background-image: none !important; }`;
    const rules = [
      `html { background: transparent !important; background-color: transparent !important; color-scheme: ${value.mode}; box-sizing: border-box; touch-action: pan-y; }`,
      ...(family ? [`:where(html) { font-family: ${family}; }`] : []),
      `body { color: ${palette.text} !important; background: transparent !important; background-color: transparent !important;${bodyFontRule} font-size: ${value.fontSize}px !important; line-height: ${value.lineHeight} !important; letter-spacing: ${value.letterSpacing}em; word-spacing: ${value.wordSpacing}em; text-align: ${bodyTextAlign}; padding-top: 0.5rem !important; padding-bottom: ${value.bottomMargin}px !important; box-sizing: border-box; touch-action: pan-y; }`,
      paragraphRule,
    ];
    if (shouldResetDescendantColors) {
      rules.push(
        `${DESCENDANT_COLOR_RESET_SELECTOR} { color: ${palette.text} !important; background-color: transparent !important; }`,
      );
    }
    if (darkCalloutTint) {
      rules.push(`blockquote, aside, pre, th { background-color: ${darkCalloutTint} !important; }`);
    }
    rules.push(
      'img, svg, video, canvas, figure, table, pre, blockquote { max-width: 100% !important; box-sizing: border-box !important; }',
      'img, svg, video, canvas, figure { max-height: 100% !important; object-fit: contain; }',
      'pre { white-space: pre-wrap !important; overflow-wrap: anywhere !important; }',
      'pre code { white-space: inherit !important; }',
      'table { display: block !important; overflow-x: auto !important; -webkit-overflow-scrolling: touch; touch-action: pan-x pan-y; }',
      'img { width: auto; height: auto !important; cursor: zoom-in; }',
      'svg { cursor: zoom-in; }',
      'svg[viewBox] { height: auto !important; }',
      'a[href] img, a[href] svg { cursor: pointer; }',
      `a[href] { ${linkStyles} text-underline-offset: 0.15em; }`,
      linkSubtreeRule,
      `a[href]:link, a[href]:visited, a[href]:hover, a[href]:active { ${linkStyles} }`,
      'a:not([href]) { color: inherit !important; text-decoration: none !important; text-decoration-line: none !important; }',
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
    const shouldNormalizeLightSurfaces =
      (this.appearance?.mode ?? 'light') === 'light' && publisherStyles;
    const lightPalette = shouldNormalizeLightSurfaces ? this.resolvePalette('light') : null;
    const apply = (item: Contents | undefined, doc: Document | null | undefined) => {
      if (item && (this.hardeningContents.has(item) || this.unloadedContents.has(item))) return;
      if (doc && !documents.has(doc)) {
        documents.add(doc);
        this.applyThemeCssToDocument(doc, css);
        this.restoreLightPublisherSurfaces(doc);
        this.syncPublisherStyles(doc, publisherStyles);
        if (lightPalette) {
          this.syncLightPublisherSurfaces(doc, lightPalette);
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
      this.invalidateVisualIndex(document);
    }
  }

  private getSpine(): NonNullable<ReaderSession['spine']> {
    if (this.spine) return this.spine;
    const sections: SpineSection[] = [];
    const indexes = new Map<string, number>();
    const spineHrefs: string[] = [];
    this.book.spine.each((section: SpineSection) => {
      if (!indexes.has(section.href)) indexes.set(section.href, sections.length);
      sections.push(section);
      spineHrefs.push(section.href);
    });
    this.guardSpineSections(this.book as unknown as EpubBookLike, sections);
    const hrefs = createSpineHrefLookup(spineHrefs);
    this.spine = { sections, indexes, hrefs, spineHrefs };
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
    const pageIndex = this.pageIndex(location.start.displayed.page, pageCount, divisor);
    return { pageIndex, pageCount };
  }

  private pageIndex(displayedPage: number, pageCount: number, divisor: number): number {
    const displayedIndex = Math.min(
      pageCount - 1,
      Math.max(0, Math.floor((displayedPage - 1) / divisor)),
    );
    const container = this.epubContainer;
    if (pageCount > 1 && container) {
      if (this.getAxis() === 'vertical') {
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

  private resolvePalette(mode: ReadingMode): ResolvedReaderPalette {
    const root = document.documentElement;
    const theme = root.dataset.theme ?? '';
    const cacheKey = `${mode}\0${theme}\0${root.dataset.mode ?? ''}\0${root.getAttribute('style') ?? ''}`;
    const cached = this.paletteCache.get(cacheKey);
    if (cached) return cached;
    const computed = getComputedStyle(root);
    const resolved = resolveReaderPalette(mode, (token) => computed.getPropertyValue(token), {
      eink: theme === 'eink',
    });
    this.paletteCache.set(cacheKey, resolved);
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
