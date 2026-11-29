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
    fontSize: Math.min(34, Math.max(14, Number(parsed.fontSize ?? defaultAppearance.fontSize))),
    lineHeight: Math.min(
      2,
      Math.max(1.2, Number(parsed.lineHeight ?? defaultAppearance.lineHeight)),
    ),
    bottomMargin: Math.min(
      64,
      Math.max(0, Number(parsed.bottomMargin ?? defaultAppearance.bottomMargin)),
    ),
    publisherStyles: parsed.publisherStyles !== false,
    progressBar: parsed.progressBar !== false,
    volumeButtons: parsed.volumeButtons === true,
  };
}
