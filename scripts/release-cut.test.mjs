import { describe, expect, it } from 'vitest';
import { bumpSemver } from './release-cut.mjs';

describe('bumpSemver', () => {
  it('increments patch, minor, and major versions cleanly', () => {
    expect(bumpSemver('0.3.5', 'patch')).toBe('0.3.6');
    expect(bumpSemver('0.3.5', 'minor')).toBe('0.4.0');
    expect(bumpSemver('0.3.5', 'major')).toBe('1.0.0');
    expect(bumpSemver('0.3.5', '0.5.2')).toBe('0.5.2');
  });

  it('rejects invalid current versions or bump targets', () => {
    expect(() => bumpSemver('0.3.5+284', 'minor')).toThrow(/Invalid SemVer/);
    expect(() => bumpSemver('0.3.5', 'nightly')).toThrow(/Invalid bump/);
  });
});
