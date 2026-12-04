import { describe, expect, it } from 'vitest';
import { parseKavitaXPath, scopeKavitaXPath } from './kavita-xpath';

describe('scopeKavitaXPath', () => {
  it('preserves the chapter-zero position of a native Kavita locator', () => {
    const resolved = scopeKavitaXPath('//body/section[2]/p/text()[1].12', 0, 8);
    expect(parseKavitaXPath(resolved!)).toEqual({
      spineIndex: 0,
      contentXPath: '/html/body/section[2]/p[1]',
    });
  });

  it('keeps an existing fragment index and avoids inventing a locator at completion', () => {
    const legacy = '//body/DocFragment[3]/body/p[2]';
    expect(scopeKavitaXPath(legacy, 3, 8)).toBe(legacy);
    expect(scopeKavitaXPath('//body/p[2]', 8, 8)).toBe('//body/p[2]');
  });
});
