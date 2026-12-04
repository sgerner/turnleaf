import { describe, expect, it } from 'vitest';
import { defaultReaderFontSize, resolveDynamicTypeScale } from './appearance';

describe('reader Dynamic Type scaling', () => {
  it('clamps supported Dynamic Type scale values', () => {
    expect(resolveDynamicTypeScale(0.5)).toBe(0.85);
    expect(resolveDynamicTypeScale(1.5)).toBe(1.5);
    expect(resolveDynamicTypeScale(3)).toBe(2);
  });

  it('uses the default reader size at 1x and scales it within the reader range', () => {
    expect(defaultReaderFontSize(1)).toBe(18);
    expect(defaultReaderFontSize(1.5)).toBe(27);
    expect(defaultReaderFontSize(2)).toBe(34);
  });

  it('falls back to the default scale for invalid values', () => {
    expect(resolveDynamicTypeScale('large')).toBe(1);
    expect(defaultReaderFontSize(Number.NaN)).toBe(18);
  });
});
