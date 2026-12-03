export type ReadingMode = 'light' | 'dark';
export type ReaderFontFamily = 'book' | 'sans' | 'accessible' | 'dyslexic' | 'publisher';

const READER_FONT_FAMILIES: ReadonlySet<ReaderFontFamily> = new Set([
  'book',
  'sans',
  'accessible',
  'dyslexic',
  'publisher',
]);

export function isReaderFontFamily(value: unknown): value is ReaderFontFamily {
  return typeof value === 'string' && READER_FONT_FAMILIES.has(value as ReaderFontFamily);
}

export interface Appearance {
  mode: ReadingMode;
  fontFamily: ReaderFontFamily;
  fontSize: number;
  lineHeight: number;
  paragraphSpacing: number;
  letterSpacing: number;
  wordSpacing: number;
  margin: number;
  bottomMargin: number;
  alignment: 'start' | 'justify';
  publisherStyles: boolean;
  hyphenation: boolean;
  progressBar: boolean;
  keepAwake: boolean;
  volumeButtons: boolean;
}

export const MIN_PAGE_MARGIN = 8;
export const MAX_PAGE_MARGIN = 56;

export const defaultAppearance: Appearance = {
  mode: 'light',
  fontFamily: 'book',
  fontSize: 18,
  lineHeight: 1.55,
  paragraphSpacing: 0.6,
  letterSpacing: 0,
  wordSpacing: 0,
  margin: 24,
  bottomMargin: 0,
  alignment: 'start',
  publisherStyles: true,
  hyphenation: false,
  progressBar: true,
  keepAwake: false,
  volumeButtons: false,
};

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

export function serializeAppearance(value: Appearance): string {
  return JSON.stringify(value);
}

const MIN_FONT_SIZE = 14;
const MAX_FONT_SIZE = 34;

export function resolveDynamicTypeScale(
  root: Element | null = typeof document !== 'undefined' ? document.documentElement : null,
): number {
  if (!root) return 1;
  const inlineValue =
    'style' in root && root.style && typeof root.style === 'object'
      ? (root as HTMLElement).style.getPropertyValue('--turnleaf-text-scale').trim()
      : '';
  const computedValue =
    !inlineValue && typeof getComputedStyle === 'function'
      ? getComputedStyle(root).getPropertyValue('--turnleaf-text-scale').trim()
      : inlineValue;
  const parsed = Number(computedValue);
  if (!Number.isFinite(parsed) || parsed <= 0) return 1;
  return Math.min(2, Math.max(0.85, parsed));
}

export function defaultReaderFontSize(
  root: Element | null = typeof document !== 'undefined' ? document.documentElement : null,
): number {
  const scaled = Math.round(defaultAppearance.fontSize * resolveDynamicTypeScale(root));
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, scaled));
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
  const mode: ReadingMode = parsed.mode === 'dark' ? 'dark' : 'light';
  const fontFamily: Appearance['fontFamily'] = isReaderFontFamily(parsed.fontFamily)
    ? parsed.fontFamily
    : defaultAppearance.fontFamily;
  const alignment: Appearance['alignment'] = parsed.alignment === 'justify' ? 'justify' : 'start';
  return {
    mode,
    fontFamily,
    fontSize: clampNumber(
      parsed.fontSize,
      MIN_FONT_SIZE,
      MAX_FONT_SIZE,
      defaultAppearance.fontSize,
    ),
    lineHeight: clampNumber(parsed.lineHeight, 1.2, 2, defaultAppearance.lineHeight),
    paragraphSpacing: clampNumber(
      parsed.paragraphSpacing,
      0,
      1.5,
      defaultAppearance.paragraphSpacing,
    ),
    letterSpacing: clampNumber(parsed.letterSpacing, 0, 0.2, defaultAppearance.letterSpacing),
    wordSpacing: clampNumber(parsed.wordSpacing, 0, 0.25, defaultAppearance.wordSpacing),
    margin: clampPageMargin(parsed.margin),
    bottomMargin: clampNumber(parsed.bottomMargin, 0, 64, defaultAppearance.bottomMargin),
    alignment,
    publisherStyles:
      typeof parsed.publisherStyles === 'boolean'
        ? parsed.publisherStyles
        : defaultAppearance.publisherStyles,
    hyphenation: parsed.hyphenation === true,
    progressBar:
      typeof parsed.progressBar === 'boolean' ? parsed.progressBar : defaultAppearance.progressBar,
    keepAwake: parsed.keepAwake === true,
    volumeButtons: parsed.volumeButtons === true,
  };
}
