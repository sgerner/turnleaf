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

export function parseAppearance(value: string): Appearance {
  const parsed = JSON.parse(value) as Partial<Appearance>;
  const mode = parsed.mode === 'dark' ? 'dark' : 'light';
  const fontFamily = isReaderFontFamily(parsed.fontFamily)
    ? parsed.fontFamily
    : defaultAppearance.fontFamily;
  return {
    ...defaultAppearance,
    ...parsed,
    mode,
    fontFamily,
    fontSize: clampNumber(parsed.fontSize, 14, 34, defaultAppearance.fontSize),
    lineHeight: clampNumber(parsed.lineHeight, 1.2, 2, defaultAppearance.lineHeight),
    paragraphSpacing: clampNumber(
      parsed.paragraphSpacing,
      0,
      1.5,
      defaultAppearance.paragraphSpacing,
    ),
    margin: clampPageMargin(parsed.margin),
    bottomMargin: clampNumber(parsed.bottomMargin, 0, 64, defaultAppearance.bottomMargin),
    publisherStyles: parsed.publisherStyles !== false,
    progressBar: parsed.progressBar !== false,
    volumeButtons: parsed.volumeButtons === true,
  };
}
