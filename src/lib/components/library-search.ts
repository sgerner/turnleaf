export const MAX_FILTER_OPTIONS = 50;

const defaultCollator = new Intl.Collator();

export function normalizeLibrarySearch(value: string): string {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function collectUniqueSortedValues<T>(
  items: readonly T[],
  pick: (item: T) => string | null | undefined,
  compare: (a: string, b: string) => number = defaultCollator.compare,
): string[] {
  const unique = new Set<string>();
  for (const item of items) {
    const value = pick(item);
    if (value) unique.add(value);
  }
  return [...unique].sort(compare);
}
