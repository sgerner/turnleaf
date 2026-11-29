export type ReadingMode = 'light' | 'dark';

export interface Appearance {
  mode: ReadingMode;
  fontFamily: 'book' | 'sans' | 'accessible';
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

function clampAppearanceNumber(raw: unknown, min: number, max: number, fallback: number): number {
  const numeric =
    typeof raw === 'number' ? raw : raw === null || raw === undefined ? fallback : Number(raw);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, numeric));
}

export function serializeAppearance(value: Appearance): string {
  return JSON.stringify(value);
}

export function parseAppearance(value: string): Appearance {
  const parsed = JSON.parse(value) as Partial<Appearance>;
  const mode = parsed.mode === 'dark' ? 'dark' : 'light';
  const fontFamily =
    parsed.fontFamily === 'sans' || parsed.fontFamily === 'accessible' ? parsed.fontFamily : 'book';
  const alignment = parsed.alignment === 'justify' ? 'justify' : 'start';
  return {
    ...defaultAppearance,
    ...parsed,
    mode,
    fontFamily,
    alignment,
    fontSize: clampAppearanceNumber(parsed.fontSize, 14, 40, defaultAppearance.fontSize),
    lineHeight: clampAppearanceNumber(parsed.lineHeight, 1.2, 2, defaultAppearance.lineHeight),
    paragraphSpacing: clampAppearanceNumber(
      parsed.paragraphSpacing,
      0,
      2.5,
      defaultAppearance.paragraphSpacing,
    ),
    letterSpacing: clampAppearanceNumber(
      parsed.letterSpacing,
      0,
      0.2,
      defaultAppearance.letterSpacing,
    ),
    wordSpacing: clampAppearanceNumber(parsed.wordSpacing, 0, 0.25, defaultAppearance.wordSpacing),
    margin: clampAppearanceNumber(parsed.margin, 8, 56, defaultAppearance.margin),
    bottomMargin: clampAppearanceNumber(parsed.bottomMargin, 0, 64, defaultAppearance.bottomMargin),
    publisherStyles: parsed.publisherStyles !== false,
    hyphenation: parsed.hyphenation === true,
    progressBar: parsed.progressBar !== false,
    keepAwake: parsed.keepAwake === true,
    volumeButtons: parsed.volumeButtons === true,
  };
}
