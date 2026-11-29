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

export function clampPageMargin(value: unknown): number {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return defaultAppearance.margin;
  }
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) {
    return defaultAppearance.margin;
  }
  return Math.min(MAX_PAGE_MARGIN, Math.max(MIN_PAGE_MARGIN, Math.round(numeric)));
}

export function serializeAppearance(value: Appearance): string {
  return JSON.stringify(value);
}

export function parseAppearance(value: string): Appearance {
  const parsed = JSON.parse(value) as Partial<Appearance>;
  const mode = parsed.mode === 'dark' ? 'dark' : 'light';
  return {
    ...defaultAppearance,
    ...parsed,
    mode,
    fontSize: Math.min(34, Math.max(14, Number(parsed.fontSize ?? defaultAppearance.fontSize))),
    lineHeight: Math.min(
      2,
      Math.max(1.2, Number(parsed.lineHeight ?? defaultAppearance.lineHeight)),
    ),
    margin: clampPageMargin(parsed.margin),
    bottomMargin: Math.min(
      64,
      Math.max(0, Number(parsed.bottomMargin ?? defaultAppearance.bottomMargin)),
    ),
    publisherStyles: parsed.publisherStyles !== false,
    progressBar: parsed.progressBar !== false,
    volumeButtons: parsed.volumeButtons === true,
  };
}
