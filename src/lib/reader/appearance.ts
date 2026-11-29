export type ReadingMode = 'light' | 'dark';

export interface Appearance {
  mode: ReadingMode;
  fontFamily: 'book' | 'sans' | 'accessible';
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

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return fallback;
  }
  if (typeof value === 'string' && value.trim() === '') {
    return fallback;
  }
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, numeric));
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
  const fontFamily: Appearance['fontFamily'] =
    parsed.fontFamily === 'book' ||
    parsed.fontFamily === 'sans' ||
    parsed.fontFamily === 'accessible'
      ? parsed.fontFamily
      : defaultAppearance.fontFamily;
  const alignment: Appearance['alignment'] = parsed.alignment === 'justify' ? 'justify' : 'start';
  return {
    mode,
    fontFamily,
    fontSize: clampFinite(parsed.fontSize, 14, 34, defaultAppearance.fontSize),
    lineHeight: clampFinite(parsed.lineHeight, 1.2, 2, defaultAppearance.lineHeight),
    paragraphSpacing: clampFinite(
      parsed.paragraphSpacing,
      0,
      1.5,
      defaultAppearance.paragraphSpacing,
    ),
    margin: clampFinite(parsed.margin, 8, 56, defaultAppearance.margin),
    bottomMargin: clampFinite(parsed.bottomMargin, 0, 64, defaultAppearance.bottomMargin),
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
