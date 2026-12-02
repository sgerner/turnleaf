export const MAX_FILTER_OPTIONS = 50;

const ASCII_ONLY = /^[ -~]*$/;
const ASCII_APOSTROPHE = /'/g;
const ASCII_NON_ALNUM = /[^a-z0-9]+/g;

const LATIN_WITH_MARKS = /\p{Script=Latin}[\p{Script=Latin}\p{Mn}]*/gu;
const NON_SPACING_MARKS = /\p{Mn}+/gu;
const APOSTROPHES = /['’]/g;
const NON_SEARCH_CHARS = /[^\p{L}\p{M}\p{N}]+/gu;

/**
 * Normalize library queries and metadata with NFKC while folding non-spacing
 * diacritics (`Mn`) only on Latin letters so Indic vowel signs and Japanese
 * voiced kana remain distinct per Unicode UAX #44.
 */
export function normalizeLibrarySearch(value: string): string {
  if (!value) return '';
  if (ASCII_ONLY.test(value)) {
    return value.toLowerCase().replace(ASCII_APOSTROPHE, '').replace(ASCII_NON_ALNUM, ' ').trim();
  }
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(LATIN_WITH_MARKS, (segment) =>
      segment.normalize('NFD').replace(NON_SPACING_MARKS, '').normalize('NFC'),
    )
    .replace(APOSTROPHES, '')
    .replace(NON_SEARCH_CHARS, ' ')
    .trim();
}
