export type ResolvedReadingMode = 'light' | 'sepia' | 'dark';
export type ReadingMode = 'system' | ResolvedReadingMode;
export type ReadingColorScheme = 'light' | 'dark';
export type ReaderFontFamily = 'book' | 'sans' | 'accessible' | 'dyslexic' | 'publisher';
export type ReaderFlow = 'paginated' | 'scrolled';
export type ReaderColumns = 'auto' | 'single' | 'two';
export type ReaderTapZones =
  'right-handed' | 'left-handed' | 'top-bottom' | 'left-right' | 'disabled';
/** What the left slot of the reading-details footer shows; tapping it switches. */
export type ReaderFooterLeft = 'chapter' | 'clock';
/**
 * How the reading-details footer is drawn: a solid bar, or small muted text in the
 * bottom margin over the page background.
 */
export type ReaderFooterStyle = 'bar' | 'subtle';
/**
 * When the reading-details footer shows: only after a tap on the progress chip, or always
 * while reading (subtle style only, since the subtle text sits in the bottom margin).
 */
export type ReaderFooterVisibility = 'tapped' | 'always';
export type ReaderOrientation = 'auto' | 'portrait' | 'landscape';
/**
 * What closing in-book search does after the reader opened a result: ask, go back to
 * the page the reader was on before searching, or keep reading from the result.
 */
export type ReaderSearchCloseBehavior = 'ask' | 'return' | 'stay';
/** What the reading-details footer shows on the right: page, chapter time, or book time. */
export type ReaderProgressDisplay = 'page' | 'chapterTime' | 'bookTime';

const PROGRESS_DISPLAYS: ReadonlySet<string> = new Set(['page', 'chapterTime', 'bookTime']);

export const READER_ORIENTATIONS: readonly ReaderOrientation[] = ['auto', 'portrait', 'landscape'];

export function isReaderOrientation(value: unknown): value is ReaderOrientation {
  return typeof value === 'string' && (READER_ORIENTATIONS as readonly string[]).includes(value);
}

const READER_FONT_FAMILIES: ReadonlySet<ReaderFontFamily> = new Set([
  'book',
  'sans',
  'accessible',
  'dyslexic',
  'publisher',
]);

const READER_FOOTER_STYLES: ReadonlySet<ReaderFooterStyle> = new Set(['bar', 'subtle']);

const READER_FOOTER_VISIBILITIES: ReadonlySet<ReaderFooterVisibility> = new Set([
  'tapped',
  'always',
]);

const READER_SEARCH_CLOSE_BEHAVIORS: ReadonlySet<ReaderSearchCloseBehavior> = new Set([
  'ask',
  'return',
  'stay',
]);

const READER_COLUMNS: ReadonlySet<ReaderColumns> = new Set(['auto', 'single', 'two']);

const READER_TAP_ZONES: ReadonlySet<ReaderTapZones> = new Set([
  'right-handed',
  'left-handed',
  'top-bottom',
  'left-right',
  'disabled',
]);

export const READING_MODES: readonly ReadingMode[] = ['system', 'light', 'sepia', 'dark'];

export function isReadingMode(value: unknown): value is ReadingMode {
  return typeof value === 'string' && (READING_MODES as readonly string[]).includes(value);
}

/**
 * Sepia is a fixed warm paper palette rendered through the light-surface pipeline, so its
 * color scheme (native system bars, `color-scheme`, publisher surfaces) is light.
 */
export function readingColorScheme(mode: ResolvedReadingMode): ReadingColorScheme {
  return mode === 'dark' ? 'dark' : 'light';
}

export function isReaderFontFamily(value: unknown): value is ReaderFontFamily {
  return typeof value === 'string' && READER_FONT_FAMILIES.has(value as ReaderFontFamily);
}

export function isReaderColumns(value: unknown): value is ReaderColumns {
  return typeof value === 'string' && READER_COLUMNS.has(value as ReaderColumns);
}

export function isReaderFooterStyle(value: unknown): value is ReaderFooterStyle {
  return typeof value === 'string' && READER_FOOTER_STYLES.has(value as ReaderFooterStyle);
}

export function isReaderFooterVisibility(value: unknown): value is ReaderFooterVisibility {
  return (
    typeof value === 'string' && READER_FOOTER_VISIBILITIES.has(value as ReaderFooterVisibility)
  );
}

export function isReaderSearchCloseBehavior(value: unknown): value is ReaderSearchCloseBehavior {
  return (
    typeof value === 'string' &&
    READER_SEARCH_CLOSE_BEHAVIORS.has(value as ReaderSearchCloseBehavior)
  );
}

export function isReaderTapZones(value: unknown): value is ReaderTapZones {
  return typeof value === 'string' && READER_TAP_ZONES.has(value as ReaderTapZones);
}

export interface Appearance {
  mode: ReadingMode;
  flow: ReaderFlow;
  columns: ReaderColumns;
  tapZones: ReaderTapZones;
  fontFamily: ReaderFontFamily;
  fontSize: number;
  lineHeight: number;
  paragraphSpacing: number;
  letterSpacing: number;
  wordSpacing: number;
  textIndent: number;
  margin: number;
  bottomMargin: number;
  alignment: 'start' | 'justify';
  publisherStyles: boolean;
  hyphenation: boolean;
  progressBar: boolean;
  /** Slide pages on turns and let paginated pages follow a horizontal drag. */
  pageAnimation: boolean;
  readingShortcuts: boolean;
  /** Show the time of day in the reading-details footer. */
  showClock: boolean;
  footerLeft: ReaderFooterLeft;
  footerStyle: ReaderFooterStyle;
  footerVisibility: ReaderFooterVisibility;
  keepAwake: boolean;
  volumeButtons: boolean;
  invertHardwareButtons: boolean;
  dimming: number;
  /** Android: lock the screen orientation while the reader is open. */
  orientation: ReaderOrientation;
  progressDisplay: ReaderProgressDisplay;
  searchCloseBehavior: ReaderSearchCloseBehavior;
}

export const MIN_PAGE_MARGIN = 8;
export const MAX_PAGE_MARGIN = 56;
export const MIN_SCREEN_DIMMING = 0;
export const MAX_SCREEN_DIMMING = 0.75;

export const defaultAppearance: Appearance = {
  mode: 'light',
  flow: 'paginated',
  columns: 'auto',
  tapZones: 'right-handed',
  fontFamily: 'book',
  fontSize: 18,
  lineHeight: 1.55,
  paragraphSpacing: 0.6,
  letterSpacing: 0,
  wordSpacing: 0,
  textIndent: 0,
  margin: 24,
  bottomMargin: 0,
  alignment: 'start',
  publisherStyles: true,
  hyphenation: false,
  progressBar: true,
  pageAnimation: true,
  readingShortcuts: true,
  showClock: true,
  footerLeft: 'chapter',
  footerStyle: 'bar',
  footerVisibility: 'tapped',
  keepAwake: false,
  volumeButtons: false,
  invertHardwareButtons: false,
  dimming: 0,
  orientation: 'auto',
  progressDisplay: 'page',
  searchCloseBehavior: 'ask',
};

const MIN_FONT_SIZE = 14;
const MAX_FONT_SIZE = 34;

export function resolveDynamicTypeScale(
  value: unknown = typeof document !== 'undefined' && typeof getComputedStyle === 'function'
    ? getComputedStyle(document.documentElement).getPropertyValue('--turnleaf-text-scale')
    : 1,
): number {
  const scale = Number(value);
  if (!Number.isFinite(scale) || scale <= 0) return 1;
  return Math.min(2, Math.max(0.85, scale));
}

export function defaultReaderFontSize(scale?: unknown): number {
  const scaled = Math.round(defaultAppearance.fontSize * resolveDynamicTypeScale(scale));
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, scaled));
}

function readOwnField(record: Record<string, unknown>, key: keyof Appearance): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, numeric));
}

export function clampPageMargin(value: unknown): number {
  return Math.round(clampNumber(value, MIN_PAGE_MARGIN, MAX_PAGE_MARGIN, defaultAppearance.margin));
}

export function clampScreenDimming(value: unknown): number {
  return clampNumber(value, MIN_SCREEN_DIMMING, MAX_SCREEN_DIMMING, defaultAppearance.dimming);
}

export function serializeAppearance(value: Appearance): string {
  return JSON.stringify(value);
}

export function parseAppearance(value: string): Appearance {
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    return { ...defaultAppearance };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...defaultAppearance };
  }
  const parsed = raw as Record<string, unknown>;
  const rawMode = readOwnField(parsed, 'mode');
  const mode: ReadingMode = isReadingMode(rawMode) ? rawMode : defaultAppearance.mode;
  const rawFlow = readOwnField(parsed, 'flow');
  const flow: ReaderFlow = rawFlow === 'scrolled' ? 'scrolled' : 'paginated';
  const rawColumns = readOwnField(parsed, 'columns');
  const columns: ReaderColumns = isReaderColumns(rawColumns)
    ? rawColumns
    : defaultAppearance.columns;
  const rawTapZones = readOwnField(parsed, 'tapZones');
  const tapZones: ReaderTapZones = isReaderTapZones(rawTapZones)
    ? rawTapZones
    : defaultAppearance.tapZones;
  const rawFontFamily = readOwnField(parsed, 'fontFamily');
  const fontFamily: Appearance['fontFamily'] = isReaderFontFamily(rawFontFamily)
    ? rawFontFamily
    : defaultAppearance.fontFamily;
  const rawAlignment = readOwnField(parsed, 'alignment');
  const alignment: Appearance['alignment'] = rawAlignment === 'justify' ? 'justify' : 'start';
  const rawPublisherStyles = readOwnField(parsed, 'publisherStyles');
  const rawProgressBar = readOwnField(parsed, 'progressBar');
  const rawReadingShortcuts = readOwnField(parsed, 'readingShortcuts');
  const rawPageAnimation = readOwnField(parsed, 'pageAnimation');
  const rawShowClock = readOwnField(parsed, 'showClock');
  const rawOrientation = readOwnField(parsed, 'orientation');
  const rawProgressDisplay = readOwnField(parsed, 'progressDisplay');
  const rawFooterStyle = readOwnField(parsed, 'footerStyle');
  const rawFooterVisibility = readOwnField(parsed, 'footerVisibility');
  const rawSearchCloseBehavior = readOwnField(parsed, 'searchCloseBehavior');
  return {
    mode,
    flow,
    columns,
    tapZones,
    fontFamily,
    fontSize: clampNumber(readOwnField(parsed, 'fontSize'), 14, 34, defaultAppearance.fontSize),
    lineHeight: clampNumber(
      readOwnField(parsed, 'lineHeight'),
      1.2,
      2,
      defaultAppearance.lineHeight,
    ),
    paragraphSpacing: clampNumber(
      readOwnField(parsed, 'paragraphSpacing'),
      0,
      2,
      defaultAppearance.paragraphSpacing,
    ),
    letterSpacing: clampNumber(
      readOwnField(parsed, 'letterSpacing'),
      0,
      0.2,
      defaultAppearance.letterSpacing,
    ),
    wordSpacing: clampNumber(
      readOwnField(parsed, 'wordSpacing'),
      0,
      0.25,
      defaultAppearance.wordSpacing,
    ),
    textIndent: clampNumber(readOwnField(parsed, 'textIndent'), 0, 2, defaultAppearance.textIndent),
    margin: clampPageMargin(readOwnField(parsed, 'margin')),
    bottomMargin: clampNumber(
      readOwnField(parsed, 'bottomMargin'),
      0,
      64,
      defaultAppearance.bottomMargin,
    ),
    alignment,
    publisherStyles:
      typeof rawPublisherStyles === 'boolean'
        ? rawPublisherStyles
        : defaultAppearance.publisherStyles,
    hyphenation: readOwnField(parsed, 'hyphenation') === true,
    progressBar:
      typeof rawProgressBar === 'boolean' ? rawProgressBar : defaultAppearance.progressBar,
    pageAnimation:
      typeof rawPageAnimation === 'boolean' ? rawPageAnimation : defaultAppearance.pageAnimation,
    readingShortcuts:
      typeof rawReadingShortcuts === 'boolean'
        ? rawReadingShortcuts
        : defaultAppearance.readingShortcuts,
    showClock: typeof rawShowClock === 'boolean' ? rawShowClock : defaultAppearance.showClock,
    footerLeft: readOwnField(parsed, 'footerLeft') === 'clock' ? 'clock' : 'chapter',
    footerStyle: isReaderFooterStyle(rawFooterStyle)
      ? rawFooterStyle
      : defaultAppearance.footerStyle,
    footerVisibility: isReaderFooterVisibility(rawFooterVisibility)
      ? rawFooterVisibility
      : defaultAppearance.footerVisibility,
    keepAwake: readOwnField(parsed, 'keepAwake') === true,
    volumeButtons: readOwnField(parsed, 'volumeButtons') === true,
    invertHardwareButtons: readOwnField(parsed, 'invertHardwareButtons') === true,
    dimming: clampScreenDimming(readOwnField(parsed, 'dimming')),
    orientation: isReaderOrientation(rawOrientation)
      ? rawOrientation
      : defaultAppearance.orientation,
    progressDisplay:
      typeof rawProgressDisplay === 'string' && PROGRESS_DISPLAYS.has(rawProgressDisplay)
        ? (rawProgressDisplay as ReaderProgressDisplay)
        : defaultAppearance.progressDisplay,
    searchCloseBehavior: isReaderSearchCloseBehavior(rawSearchCloseBehavior)
      ? rawSearchCloseBehavior
      : defaultAppearance.searchCloseBehavior,
  };
}
