import { describe, expect, it } from 'vitest';
import { normalizeLibrarySearch } from './library-search';

describe('normalizeLibrarySearch', () => {
  it('folds Latin accents in both NFC and NFD forms while lowercasing', () => {
    const precomposed = normalizeLibrarySearch('Café des Rêves');
    const decomposed = normalizeLibrarySearch('Cafe\u0301 des Re\u0302ves');
    const plain = normalizeLibrarySearch('cafe des reves');

    expect(precomposed).toBe('cafe des reves');
    expect(decomposed).toBe('cafe des reves');
    expect(precomposed).toBe(plain);
    expect(normalizeLibrarySearch('Émile Zola')).toBe('emile zola');
  });

  it('normalizes NFKC compatibility width and ligatures', () => {
    expect(normalizeLibrarySearch('Ｃａｆｅ́')).toBe('cafe');
    expect(normalizeLibrarySearch('ﬁreﬂy')).toBe('firefly');
  });

  it('preserves Devanagari dependent vowel signs (matras) and nasalization marks', () => {
    const kitab = normalizeLibrarySearch('किताब');
    const kutub = normalizeLibrarySearch('कुतुब');
    const kahaniyan = normalizeLibrarySearch('कहानियाँ');
    const kahaniya = normalizeLibrarySearch('कहानिया');

    expect(kitab).toBe('किताब');
    expect(kutub).toBe('कुतुब');
    expect(kitab).not.toBe(kutub);
    expect(kahaniyan).not.toBe(kahaniya);
  });

  it('preserves Japanese kana voicing marks (dakuten and handakuten)', () => {
    const ginkou = normalizeLibrarySearch('ぎんこう');
    const ginkouDecomposed = normalizeLibrarySearch('き\u3099んこう');
    const kinkou = normalizeLibrarySearch('きんこう');
    const pan = normalizeLibrarySearch('ぱん');
    const han = normalizeLibrarySearch('はん');

    expect(ginkou).toBe('ぎんこう');
    expect(ginkouDecomposed).toBe('ぎんこう');
    expect(ginkou).not.toBe(kinkou);
    expect(pan).not.toBe(han);
  });

  it('normalizes and filters 10,000 multilingual book records well within interactive budgets', () => {
    const corpus = Array.from({ length: 10_000 }, (_, index) => {
      if (index === 4_999) {
        return normalizeLibrarySearch('किताब और कहानियाँ प्रेमचंद');
      }
      if (index === 9_999) {
        return normalizeLibrarySearch('ぎんこう物語 夏目漱石');
      }
      return normalizeLibrarySearch(`Café Volume ${index} Émile Zola किताब-${index % 7}`);
    });

    const queryHindi = normalizeLibrarySearch('कुतुब');
    const queryJapanese = normalizeLibrarySearch('ぎんこう');
    const start = performance.now();
    const hindiMatches = corpus.filter((entry) => entry.includes(queryHindi));
    const japaneseMatches = corpus.filter((entry) => entry.includes(queryJapanese));
    const elapsedMs = performance.now() - start;

    expect(hindiMatches).toHaveLength(0);
    expect(japaneseMatches).toHaveLength(1);
    expect(elapsedMs).toBeLessThan(200);
  });
});
