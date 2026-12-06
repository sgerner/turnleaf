import { describe, expect, it } from 'vitest';
import {
  deriveLocatorSpineIndex,
  descopeKavitaXPath,
  parseCfiSpineIndex,
  parseKavitaXPath,
  scopeKavitaXPath,
} from './kavita-xpath';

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

  it('maps pageNum === 1 on single-spine EPUBs (totalPages === 1) to DocFragment[1]', () => {
    const scoped = scopeKavitaXPath('//body/section[1]/p[5]', 1, 1);
    expect(scoped).toBe('//body/DocFragment[1]/body/section[1]/p[5]');
    expect(parseKavitaXPath(scoped!)).toEqual({
      spineIndex: 0,
      contentXPath: '/html/body/section[1]/p[5]',
    });
  });
});

describe('descopeKavitaXPath', () => {
  it('strips DocFragment wrappers to chapter-scoped //body/... locators for Kavita Web', () => {
    expect(descopeKavitaXPath('//body/DocFragment[1]/body/p[5]')).toBe('//body/p[5]');
    expect(descopeKavitaXPath('/body/DocFragment[6]/body/section[2]/p[4]/')).toBe(
      '//body/section[2]/p[4]',
    );
    expect(descopeKavitaXPath('//body/DocFragment[1]/body')).toBe('//body');
    expect(descopeKavitaXPath('//body/p[5]')).toBe('//body/p[5]');
    expect(descopeKavitaXPath('   ')).toBeNull();
    expect(descopeKavitaXPath(null)).toBeNull();
  });
});

describe('parseCfiSpineIndex and deriveLocatorSpineIndex', () => {
  it('parses 0-based spine indices from even EPUB CFI spine steps and rejects malformed steps', () => {
    expect(parseCfiSpineIndex('epubcfi(/6/2!/4/2)')).toBe(0);
    expect(parseCfiSpineIndex('epubcfi(/6/6!/4/2/1:0)')).toBe(2);
    expect(parseCfiSpineIndex('epubcfi(/6/18!/4/6)')).toBe(8);
    expect(parseCfiSpineIndex('epubcfi(/6/5!/4/2)')).toBeNull();
    expect(parseCfiSpineIndex('epubcfi(/6/0!/4/2)')).toBeNull();
    expect(parseCfiSpineIndex('')).toBeNull();
    expect(parseCfiSpineIndex(null)).toBeNull();
  });

  it('prefers DocFragment XPath spine indices and falls back to EPUB CFI when XPath lacks DocFragment', () => {
    expect(deriveLocatorSpineIndex('//body/DocFragment[3]/body/p[1]', 'epubcfi(/6/2!/4/2)')).toBe(
      2,
    );
    expect(deriveLocatorSpineIndex('//body/div[1]/p[5]', 'epubcfi(/6/6!/4/2/1:0)')).toBe(2);
    expect(deriveLocatorSpineIndex(null, 'epubcfi(/6/6!/4/2/1:0)')).toBe(2);
    expect(deriveLocatorSpineIndex('//body/div[1]/p[5]', null)).toBeUndefined();
    expect(deriveLocatorSpineIndex(null, null)).toBeUndefined();
  });
});
